const assert = require('node:assert/strict');
const YAML = require('yaml');
const {
  chartValues, fixture, lint, render, renderFailure, resource,
} = require('./helpers/helm');

function hasInlineTaskSpec(value) {
  if (Array.isArray(value)) return value.some(hasInlineTaskSpec);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) =>
    key === 'taskSpec' || hasInlineTaskSpec(child));
}

function buildValues(profile = 'quarkus-jvm') {
  const values = chartValues('charts/component/container');
  assert.equal(values.implementationProfile, 'quarkus-camel-openapi');
  assert.deepEqual(values.runtime.health, {
    initialDelaySeconds: 10,
    periodSeconds: 10,
  });
  values.systemName = 'orders';
  values.componentName = 'checkout';
  values.namespace = 'orders-build';
  values.environment = 'sandbox';
  values.build.enabled = true;
  values.build.profile = profile;
  values.build.environment = 'sandbox';
  values.image.tag = 'latest';
  values.runtime.imagePullSecretNames = ['runtime-pull-auth'];
  values.runtime.envFromSecretNames = ['checkout-runtime'];
  return values;
}

function promotionValues(tag = 'v1.2.3') {
  const values = buildValues();
  values.build.enabled = false;
  values.environment = 'stage';
  values.namespace = 'orders-preprod';
  values.image.tag = tag;
  values.promotion.sourceEnvironment = 'sandbox';
  return values;
}

function resolvedTask(task) {
  return Object.fromEntries(task.taskRef.params.map(param => [param.name, param.value]));
}

test('environment-only container state creates an ImageStream without a workload', () => {
  const values = chartValues('charts/component/container');
  values.systemName = 'orders';
  values.componentName = 'checkout';
  values.namespace = 'orders-preprod';
  values.environment = 'stage';
  values.build.enabled = false;
  values.build.environment = 'sandbox';

  lint('charts/component/container', values);
  const resources = render('charts/component/container', values);
  resource(resources, 'ImageStream', 'checkout');
  assert.deepEqual(resources.map(item => item.kind), ['ImageStream']);
});

test.each([
  ['quarkus-jvm', 'maven', 'registry.access.redhat.com/ubi9/openjdk-21:1.24',
    './src/main/docker/Dockerfile.jvm', '/q/health/ready', '/q/health/live', 9000],
  ['quarkus-native', 'maven', 'quay.io/quarkus/ubi9-quarkus-mandrel-builder-image:jdk-21',
    './src/main/docker/Dockerfile.native', '/q/health/ready', '/q/health/live', 9000],
  ['spring-boot', 'maven', 'registry.access.redhat.com/ubi9/openjdk-21:1.24',
    './src/main/docker/Dockerfile', '/actuator/health/readiness',
    '/actuator/health/liveness', 8081],
  ['nodejs', 'nodejs', null, './Dockerfile', '/health/ready', '/health/live', 8080],
])('container chart resolves the %s approved recipe', (
  profile, packageTaskName, builderImage, dockerfile, readinessPath, livenessPath, healthPort,
) => {
  const values = buildValues(profile);
  values.implementationProfile = profile === 'spring-boot'
    ? 'spring-boot-openapi'
    : profile === 'nodejs' ? 'nodejs-openapi' : 'quarkus-camel-openapi';
  lint('charts/component/container', values);
  const resources = render('charts/component/container', values);
  const pipeline = resource(resources, 'Pipeline', 'checkout');
  const packageTask = pipeline.spec.tasks.find(task => task.name === 'package');
  assert.deepEqual(resolvedTask(packageTask), {
    kind: 'task',
    name: packageTaskName,
    namespace: 'tekton-tasks',
  });
  const params = Object.fromEntries(packageTask.params.map(param => [param.name, param.value]));
  if (builderImage) assert.equal(params.MAVEN_IMAGE, builderImage);
  else {
    assert.match(params.SCRIPT, /npm ci[\s\S]*npm test/);
    assert.doesNotMatch(params.SCRIPT, /npm run build/);
  }
  const buildah = pipeline.spec.tasks.find(task => task.name === 'build-and-push');
  assert.equal(buildah.params.find(param => param.name === 'DOCKERFILE').value, dockerfile);

  const container = resource(resources, 'Deployment', 'checkout').spec.template.spec.containers[0];
  assert.equal(container.readinessProbe.httpGet.path, readinessPath);
  assert.equal(container.livenessProbe.httpGet.path, livenessPath);
  assert.equal(container.readinessProbe.httpGet.port, healthPort);
});

test('container chart renders shared delivery capabilities and runtime contracts', () => {
  const values = buildValues();
  lint('charts/component/container', values);
  const resources = render('charts/component/container', values);
  resource(resources, 'ImageStream', 'checkout');
  const pipeline = resource(resources, 'Pipeline', 'checkout');
  const taskNames = pipeline.spec.tasks.map(task => task.name);
  assert.ok(taskNames.includes('package'));
  assert.ok(taskNames.includes('build-and-push'));
  assert.ok(taskNames.includes('materialize-release'));
  resource(resources, 'Job', 'checkout-initial-build');
  resource(resources, 'Deployment', 'checkout');

  const pod = resource(resources, 'Deployment', 'checkout').spec.template.spec;
  assert.deepEqual(pod.imagePullSecrets, [{name: 'runtime-pull-auth'}]);
  assert.deepEqual(pod.containers[0].envFrom,
    [{secretRef: {name: 'checkout-runtime'}}]);

  const materialize = pipeline.spec.tasks.find(task => task.name === 'materialize-release');
  assert.doesNotMatch(YAML.stringify(materialize), /maven|buildah/i);
  assert.equal(materialize.taskRef.resolver, 'cluster');
  assert.deepEqual(resolvedTask(materialize), {
    kind: 'task',
    name: 'skopeo-copy',
    namespace: 'openshift-pipelines',
  });
  assert.doesNotMatch(YAML.stringify(materialize), /taskSpec|skopeo copy|quay\.io\/skopeo/i);
  const guard = pipeline.spec.tasks.find(task => task.name === 'assert-release-version');
  assert.deepEqual(resolvedTask(guard), {
    kind: 'task', name: 'assert-image-tag-compatible', namespace: 'tekton-tasks',
  });
  assert.deepEqual(materialize.runAfter, ['assert-release-version']);
  assert.match(Object.fromEntries(materialize.params.map(param => [param.name, param.value]))
    .SOURCE_IMAGE_URL, /@\$\(tasks\.assert-release-version\.results\.sourceDigest\)$/);
  for (const copyTaskName of ['publish-latest', 'materialize-release']) {
    const copyTask = pipeline.spec.tasks.find(task => task.name === copyTaskName);
    assert.deepEqual(copyTask.params.map(param => param.name), [
      'SOURCE_IMAGE_URL',
      'DESTINATION_IMAGE_URL',
      'SRC_TLS_VERIFY',
      'DEST_TLS_VERIFY',
    ]);
  }
  const restart = pipeline.spec.tasks.find(task => task.name === 'restart-runtime');
  assert.deepEqual(resolvedTask(restart), {
    kind: 'task', name: 'openshift-client', namespace: 'openshift-pipelines',
  });
  assert.match(restart.params.find(param => param.name === 'SCRIPT').value,
    /oc rollout restart[\s\S]*oc rollout status/);
  assert.equal(pipeline.spec.tasks.some(task => task.taskSpec), false);
  assert.equal(resources.some(item => item.kind === 'Secret'), false);
});

test('promoted container runtime omits build resources and produces stable release launchers', () => {
  const first = render('charts/component/container', promotionValues('v1.2.3'));
  const second = render('charts/component/container', promotionValues('v1.2.3'));
  const changed = render('charts/component/container', promotionValues('v1.2.4'));
  resource(first, 'ImageStream', 'checkout');
  resource(first, 'Deployment', 'checkout');
  const firstJob = resource(first, 'Job');
  const secondJob = resource(second, 'Job');
  const changedJob = resource(changed, 'Job');

  assert.equal(first.some(item =>
    ['Pipeline', 'EventListener', 'TriggerTemplate', 'TriggerBinding'].includes(item.kind)), false);
  assert.equal(firstJob.metadata.name, secondJob.metadata.name);
  assert.notEqual(firstJob.metadata.name, changedJob.metadata.name);
  assert.equal(firstJob.metadata.annotations['contract-first-idp.github.io/release-tag'], 'v1.2.3');
  assert.doesNotMatch(YAML.stringify(firstJob), /maven|buildah/i);
  assert.equal(first.some(item => item.kind === 'Secret'), false);

  assert.ok(firstJob.spec.template.spec.initContainers.some(container =>
    container.name === 'wait-for-promotion-pipeline'));
  assert.match(firstJob.spec.template.spec.containers[0].args.join('\n'), /tkn pipeline start/);
});

test('component promotion rejects mutable latest outside the build environment', () => {
  assert.match(renderFailure('charts/component/container', promotionValues('latest')),
    /promotion requires an immutable human release/);
});

test('developer charts use shared Tasks instead of defining their own', () => {
  const component = chartValues('charts/component/container');
  component.build.enabled = true;
  component.environment = component.build.environment;
  component.image.tag = 'latest';
  const rendered = [
    ...render('charts/component/container', component),
    ...render('charts/api/openapi', chartValues('charts/api/openapi')),
    ...render('charts/domain/environment', fixture('split-scm.yaml')),
    ...render('charts/system/environment', fixture('nonstandard-lifecycle.yaml')),
    ...render('charts/resource/postgresql', chartValues('charts/resource/postgresql')),
  ];
  assert.equal(rendered.some(resource => resource.kind === 'Task'), false,
    YAML.stringify(rendered.filter(resource => resource.kind === 'Task')));
  assert.equal(hasInlineTaskSpec(rendered), false);
});

test('signed component triggers use the same isolated task identities as bootstrap', () => {
  const values = buildValues();
  values.build.isolated = true;
  values.build.repository = 'https://gitea.example/tenant/checkout.git';
  values.build.deploymentUpdate.strategy = 'gitops';
  values.build.webhook.signatureVerification = {
    enabled: true, secretName: 'scm-webhook-signature', releaseEvent: 'create',
  };
  const resources = render('charts/component/container', values);
  const trigger = resource(resources, 'TriggerTemplate', 'checkout').spec.resourcetemplates[0].spec;
  const initial = resources.find(item => item.kind === 'ConfigMap' && item.data['pipelinerun.yaml']);
  const bootstrap = YAML.parse(initial.data['pipelinerun.yaml']).spec;
  assert.deepEqual(trigger.taskRunSpecs, bootstrap.taskRunSpecs);
  const identities = Object.fromEntries(trigger.taskRunSpecs.map(task => [task.pipelineTaskName, task]));
  for (const name of ['clone', 'package', 'prepare-image-context']) {
    assert.equal(identities[name].serviceAccountName, 'cf-idp-source-build');
    assert.equal(identities[name].podTemplate.automountServiceAccountToken, false);
  }
  const listener = resource(resources, 'EventListener', 'checkout');
  for (const trigger of listener.spec.triggers) {
    assert.equal(trigger.interceptors[0].ref.name, 'github');
    assert.deepEqual(trigger.interceptors[0].params[0].value,
      {secretName: 'scm-webhook-signature', secretKey: 'secret'});
    assert.match(trigger.interceptors[1].params[0].value, /body.repository.full_name == 'tenant\/checkout'/);
  }
  assert.deepEqual(listener.spec.triggers[1].interceptors[0].params[1].value, ['create']);

  const pipeline = resource(resources, 'Pipeline', 'checkout');
  const tasks = Object.fromEntries(pipeline.spec.tasks.map(task => [task.name, task]));
  assert.equal(tasks['publish-latest'], undefined);
  assert.equal(tasks['promote-runtime'], undefined);
  assert.equal(resources.some(item => item.kind === 'Deployment'), false);
  values.image.digest = 'sha256:' + '1'.repeat(64);
  const selected = resource(render('charts/component/container', values), 'Deployment', 'checkout');
  assert.equal(selected.spec.template.spec.containers[0].image,
    values.image.repository + '@' + values.image.digest);
  const revisionAnnotation = 'contract-first-idp.github.io/source-revision';
  assert.equal(selected.metadata.annotations[revisionAnnotation], undefined);
  values.image.sourceRevision = 'a1'.repeat(20);
  const withRevision = resource(render('charts/component/container', values), 'Deployment', 'checkout');
  assert.equal(withRevision.metadata.annotations[revisionAnnotation], values.image.sourceRevision);
  assert.deepEqual(withRevision.spec.template, selected.spec.template);
  for (const unverifiedRevision of ['main', 1.23456789e+39]) {
    values.image.sourceRevision = unverifiedRevision;
    const unannotated = resource(render('charts/component/container', values), 'Deployment', 'checkout');
    assert.equal(unannotated.metadata.annotations[revisionAnnotation], undefined);
    assert.deepEqual(unannotated.spec.template, selected.spec.template);
  }
  assert.deepEqual(tasks['materialize-release'].runAfter, ['assert-release-version']);
});

test('isolated development trigger requires signature verification', () => {
  const values = buildValues();
  values.build.isolated = true;
  values.build.deploymentUpdate.strategy = 'gitops';
  assert.match(renderFailure('charts/component/container', values), /require signature verification/);
});

test('the signed isolated path stages Spring Boot as a bounded executable JAR', () => {
  const values = buildValues('spring-boot');
  values.build.isolated = true;
  values.build.repository = 'https://gitea.example/tenant/inventory.git';
  values.build.deploymentUpdate.strategy = 'gitops';
  values.build.webhook.signatureVerification = {
    enabled: true, secretName: 'scm-webhook-signature', releaseEvent: 'create',
  };
  const resources = render('charts/component/container', values);
  const pipeline = resource(resources, 'Pipeline', 'checkout');
  const stage = pipeline.spec.tasks.find(task => task.name === 'prepare-image-context');
  const packaging = pipeline.spec.tasks.find(task => task.name === 'package');
  const trigger = resource(resources, 'TriggerTemplate', 'checkout').spec.resourcetemplates[0].spec;
  assert.match(packaging.taskSpec.steps[0].script, /exec mvn -B clean verify\n/);
  assert.deepEqual(stage.taskSpec.steps[0].env.find(variable => variable.name === 'ARTIFACT_SUFFIX'),
    {name: 'ARTIFACT_SUFFIX', value: '.jar'});
  assert.equal(trigger.taskRunSpecs.find(task => task.pipelineTaskName === 'package').serviceAccountName,
    'cf-idp-source-build');
});

test('automatic development selection writes the existing release state from an isolated trusted task', () => {
  const values = buildValues();
  values.build.isolated = true;
  values.build.deploymentUpdate.strategy = 'gitops';
  values.build.webhook.signatureVerification = {
    enabled: true, secretName: 'scm-webhook-signature', releaseEvent: 'push',
  };
  values.build.gitopsPromotion = {
    enabled: true, repository: 'https://scm.example/team/system.git',
    branch: 'main', secretName: 'approved-writer',
  };
  const resources = render('charts/component/container', values);
  const componentTasks = resource(resources, 'Pipeline', 'checkout').spec.tasks;
  const task = componentTasks.find(item => item.name === 'select-development-image');
  assert.deepEqual(task.runAfter, ['build-and-push']);
  assert.equal(task.taskSpec.workspaces, undefined);
  assert.equal(task.taskSpec.volumes[0].secret.secretName, 'approved-writer');
  const trigger = resource(resources, 'TriggerTemplate', 'checkout').spec.resourcetemplates[0].spec;
  const identity = trigger.taskRunSpecs.find(item => item.pipelineTaskName === task.name);
  assert.equal(identity.podTemplate.automountServiceAccountToken, false);
  const otherTasks = resource(resources, 'Pipeline', 'checkout').spec.tasks.filter(item => item !== task);
  assert.doesNotMatch(YAML.stringify(otherTasks), /approved-writer/);
  const resolver = componentTasks.find(item => item.name === 'resolve-selected-release');
  assert.equal(resolver.taskSpec.volumes, undefined);
  assert.deepEqual(resolver.runAfter, ['clone']);
  assert.equal(trigger.taskRunSpecs.find(item => item.pipelineTaskName === resolver.name).serviceAccountName,
    'cf-idp-source-build');
  const tagGuard = componentTasks.find(item => item.name === 'assert-release-version');
  assert.deepEqual(tagGuard.runAfter, [resolver.name]);
  assert.match(tagGuard.params.find(item => item.name === 'source-image').value,
    /@\$\(tasks\.resolve-selected-release\.results\.digest\)$/);
  const builder = componentTasks.find(item => item.name === 'build-and-push');
  assert.equal(builder.params.find(item => item.name === 'IMAGE').value,
    '$(params.image-repository):run-$(context.pipelineRun.uid)');
});
