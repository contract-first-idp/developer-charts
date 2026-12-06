const assert = require('node:assert/strict');
const YAML = require('yaml');
const {chartValues, lint, render, resource} = require('./helpers/helm');

test('API chart wires validation and distinct immutable publication paths', () => {
  const values = chartValues('charts/api/openapi');
  values.apiName = 'orders';
  lint('charts/api/openapi', values);
  const resources = render('charts/api/openapi', values);

  const pipeline = resource(resources, 'Pipeline', 'orders-api');
  const listener = resource(resources, 'EventListener', 'orders-api');
  assert.deepEqual(new Set(listener.spec.triggers.map(trigger => trigger.name)),
    new Set(['main', 'release-tag']));

  const tasks = new Map(pipeline.spec.tasks.map(task => [task.name, task]));
  for (const name of [
    'clone', 'spectral', 'publish-git-version',
    'publish-release-version', 'microcks-import',
  ]) assert.ok(tasks.has(name), name);
  assert.ok(tasks.get('publish-git-version').runAfter.includes('spectral'));
  assert.ok(tasks.get('publish-release-version').runAfter.includes('publish-git-version'));
  assert.ok(tasks.get('microcks-import').runAfter.includes('publish-git-version'));
  const contractVersion = pipeline.spec.results.find(item => item.name === 'contract-git-version');
  assert.equal(contractVersion.value, '$(tasks.clone.results.COMMIT)');
  assert.ok(tasks.get('publish-git-version').params.find(param => param.name === 'GOALS')
    .value.includes('-Dregistry.version=' + contractVersion.value));

  for (const task of [tasks.get('publish-git-version'), tasks.get('publish-release-version')]) {
    const goals = task.params.find(param => param.name === 'GOALS').value;
    assert.ok(goals.some(goal => goal.includes('apicurio-registry-maven-plugin')));
  }
  assert.equal(pipeline.spec.tasks.some(task => task.taskSpec), false);
  assert.equal(resources.some(item => item.kind === 'Secret'), false);

  const triggerTemplate = resource(resources, 'TriggerTemplate', 'orders-api');
  const taskRunSpecs = triggerTemplate.spec.resourcetemplates[0].spec.taskRunSpecs;
  assert.equal(taskRunSpecs.find(item => item.pipelineTaskName === 'publish-git-version')
    .podTemplate.env.some(item => item.valueFrom?.secretKeyRef?.name === 'apicurio-client'), true);
  assert.equal(taskRunSpecs.find(item => item.pipelineTaskName === 'microcks-import')
    .podTemplate.env.some(item => item.valueFrom?.secretKeyRef?.name === 'microcks-client'), true);
  assert.doesNotMatch(YAML.stringify(resources), /dockerconfigjson/i);
});

test('signed API publication invokes a chart-owned Maven project outside the source checkout', () => {
  const values = chartValues('charts/api/openapi');
  values.isolated = true;
  values.webhook.signatureVerification = {enabled: true, secretName: 'scm-webhook-signature'};
  const resources = render('charts/api/openapi', values);
  const pipeline = resource(resources, 'Pipeline');
  const task = pipeline.spec.tasks.find(task => task.name === 'publish-git-version');
  assert.equal(task.taskSpec.workspaces[0].readOnly, true);
  const step = task.taskSpec.steps[0];
  assert.equal(step.workingDir, '/tmp');
  const contractVersion = pipeline.spec.results.find(item => item.name === 'contract-git-version');
  assert.equal(contractVersion.value, '$(tasks.clone.results.COMMIT)');
  assert.equal(step.env.find(variable => variable.name === 'REGISTRY_VERSION').value, contractVersion.value);
  assert.match(step.script, /cp \/opt\/cf-idp\/pom.xml/);
  assert.match(step.script, /mvn -B -f pom.xml/);
  const publisher = resource(resources, 'ConfigMap', values.apiName + '-api-publisher');
  assert.match(publisher.data['pom.xml'], /<ifExists>CREATE_VERSION<\/ifExists>/);
  assert.doesNotMatch(publisher.data['pom.xml'], /FIND_OR_CREATE_VERSION/);
  const trigger = resource(resources, 'TriggerTemplate');
  const identities = trigger.spec.resourcetemplates[0].spec.taskRunSpecs;
  for (const taskRun of identities) {
    assert.equal(taskRun.serviceAccountName, 'cf-idp-source-build');
    assert.equal(taskRun.podTemplate.automountServiceAccountToken, false);
    if (['clone', 'clone-spectral-rules', 'spectral'].includes(taskRun.pipelineTaskName)) {
      assert.equal(taskRun.podTemplate.env, undefined);
    }
    if (taskRun.pipelineTaskName === 'microcks-import') {
      assert.deepEqual(taskRun.podTemplate.env
        .filter(variable => variable.valueFrom)
        .map(variable => variable.valueFrom.secretKeyRef.name), ['microcks-client', 'microcks-client']);
    }
  }
});

test('isolated publication safely retries by checking the exact immutable bytes', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const {spawnSync} = require('node:child_process');
  const values = chartValues('charts/api/openapi');
  values.isolated = true;
  const pipeline = resource(render('charts/api/openapi', values), 'Pipeline');
  const task = pipeline.spec.tasks.find(task => task.name === 'publish-git-version');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-idp-publication-'));
  try {
    fs.writeFileSync(path.join(directory, 'specification.yaml'), 'openapi: 3.0.3\n');
    fs.writeFileSync(path.join(directory, 'pom.xml'), '<project/>');
    // The UBI publisher image provides coreutils but does not include cmp.
    fs.writeFileSync(path.join(directory, 'cmp'), '#!/bin/sh\nexit 127\n', {mode: 0o755});
    fs.writeFileSync(path.join(directory, 'curl'), `#!/bin/sh
if [ -f "$REGISTRY_STATE" ]; then
  cp "$REGISTRY_STATE" published.yaml
  printf 200
else
  printf 404
fi
`, {mode: 0o755});
    fs.writeFileSync(path.join(directory, 'mvn'), `#!/bin/sh
printf 'maven called\\n' >> "$MAVEN_CALLS"
if [ "$STUB_BEHAVIOR" = committed ]; then
  cp specification.yaml "$REGISTRY_STATE"
fi
exit 1
`, {mode: 0o755});
    const source = task.taskSpec.steps[0].script
      .replace('$(workspaces.source.path)', directory)
      .replace('/opt/cf-idp/pom.xml', path.join(directory, 'pom.xml'))
      .replace('/tmp/cf-idp-publish.', path.join(directory, 'publish.'));
    const state = path.join(directory, 'state');
    const calls = path.join(directory, 'calls');
    const run = behavior => spawnSync('sh', ['-c', source], {
      encoding: 'utf8',
      env: {...process.env, PATH: directory + ':' + process.env.PATH, REGISTRY_STATE: state, MAVEN_CALLS: calls,
        STUB_BEHAVIOR: behavior, APICURIO_GROUP: 'org.example', APICURIO_ARTIFACT: 'inventory',
        APICURIO_REGISTRY_URL: 'https://registry.example/apis/registry/v3', REGISTRY_VERSION: 'v1.2.3'},
    });
    const interrupted = run('committed');
    assert.equal(interrupted.status, 0, interrupted.stderr);
    assert.equal(run('missing').status, 0);
    fs.writeFileSync(state, 'different bytes');
    assert.match(run('missing').stderr, /already contains different bytes/);
    assert.equal(fs.readFileSync(calls, 'utf8'), 'maven called\n');
    fs.unlinkSync(state);
    const unknown = run('missing');
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /could not be verified/);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('the trusted platform can select an isolated Spectral Task without changing the default', () => {
  const values = chartValues('charts/api/openapi');
  values.apiName = 'orders';
  const taskName = input => resource(render('charts/api/openapi', input), 'Pipeline', 'orders-api')
    .spec.tasks.find(task => task.name === 'spectral').taskRef.params.find(param => param.name === 'name').value;
  assert.equal(taskName(values), 'spectral-quality-gate');
  values.spectralRules.taskName = 'qualification-spectral-quality-gate';
  assert.equal(taskName(values), 'qualification-spectral-quality-gate');
});
