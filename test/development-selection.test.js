const assert = require('node:assert/strict');
const {execFileSync, spawn, spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: pause} = require('node:timers/promises');

const publisher = path.resolve(__dirname, '../charts/component/container/files/promote-development.sh');
const release = 'components/stock/releases/integration.yaml';
const digest = digit => 'sha256:' + digit.repeat(64);
const gitExecutable = execFileSync('sh', ['-c', 'command -v git'], {encoding: 'utf8'}).trim();

function git(directory, ...args) {
  return execFileSync(gitExecutable, ['-C', directory, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
}

function repository(root, name) {
  const remote = path.join(root, name + '.git');
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  git(root, 'clone', remote, name);
  return {remote, checkout: path.join(root, name)};
}

function commit(repository, file, contents) {
  const destination = path.join(repository.checkout, file);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.writeFileSync(destination, contents);
  git(repository.checkout, 'add', file);
  git(repository.checkout, '-c', 'user.name=CF-IDP Fixture',
    '-c', 'user.email=fixture@example.invalid', 'commit', '-m', file);
  git(repository.checkout, 'push', 'origin', 'HEAD:main');
  return git(repository.checkout, 'rev-parse', 'HEAD');
}

function fixture(root) {
  const source = repository(root, 'source');
  const desired = repository(root, 'desired');
  const old = commit(source, 'source.txt', 'old');
  commit(desired, release, 'image:\n  tag: latest\n');
  const environment = (revision, image, extra = {}) => ({
    ...process.env, COMPONENT: 'stock', BUILD_ENVIRONMENT: 'integration',
    PROMOTION_AUTH_DIRECTORY: path.join(root, 'absent'),
    SOURCE_REPOSITORY: source.remote, SOURCE_BRANCH: 'main',
    DESIRED_REPOSITORY: desired.remote, DESIRED_BRANCH: 'main',
    BUILT_REVISION: revision, BUILT_DIGEST: image, ...extra,
  });
  const select = (revision, image) => spawnSync('sh', [publisher], {
    env: environment(revision, image), encoding: 'utf8',
  });
  return {source, desired, old, environment, select};
}

test('orders the built revision independently of the desired-state Git branch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-idp-select-'));
  try {
    const {source, desired, old, select} = fixture(root);
    assert.equal(select(old, digest('1')).status, 0);
    const successor = commit(source, 'source.txt', 'new');
    assert.equal(select(successor, digest('2')).status, 0);
    const selected = git(desired.remote, 'rev-parse', 'HEAD');
    const duplicate = select(successor, digest('2'));
    assert.equal(duplicate.status, 0);
    assert.match(duplicate.stdout, /same immutable selection/);
    assert.match(select(successor, digest('3')).stderr, /Different digest/);
    assert.match(select(old, digest('1')).stdout, /Source branch has advanced/);
    assert.equal(git(desired.remote, 'rev-parse', 'HEAD'), selected);

    // Simulate a rewritten source ref inside the disposable fixture. Being
    // equal to current HEAD is insufficient if source history regressed.
    git(source.checkout, 'push', '--force', 'origin', old + ':refs/heads/main');
    assert.match(select(old, digest('1')).stderr, /not an ancestor/);
    assert.equal(git(desired.remote, 'rev-parse', 'HEAD'), selected);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('late publisher cannot replace a newer selection even after checking the old HEAD', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-idp-race-'));
  let late;
  try {
    const {source, desired, old, select, environment} = fixture(root);
    const gates = path.join(root, 'gates');
    fs.mkdirSync(gates);
    fs.writeFileSync(path.join(gates, 'git'), [
      '#!/bin/sh',
      'if test "$DEFER_PUSH" = yes; then',
      '  for arg in "$@"; do',
      '    if test "$arg" = push; then',
      '      touch "$GATES/ready"',
      '      while test ! -e "$GATES/release"; do sleep 0.02; done',
      '      break',
      '    fi',
      '  done',
      'fi',
      'exec "$REAL_GIT" "$@"',
    ].join('\n'), {mode: 0o700});
    late = spawn('sh', [publisher], {
      env: environment(old, digest('1'), {
        PATH: gates + ':' + process.env.PATH, DEFER_PUSH: 'yes', GATES: gates, REAL_GIT: gitExecutable,
      }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const errors = [];
    late.stderr.on('data', chunk => errors.push(chunk.toString()));
    const finished = new Promise(resolve => late.on('close', resolve));
    for (let i = 0; i < 100 && !fs.existsSync(path.join(gates, 'ready')); i++) {
      await pause(20);
    }
    assert.ok(fs.existsSync(path.join(gates, 'ready')));
    const successor = commit(source, 'source.txt', 'new');
    const first = select(successor, digest('2'));
    assert.equal(first.status, 0, first.stderr);
    fs.writeFileSync(path.join(gates, 'release'), '');
    assert.notEqual(await finished, 0);
    assert.match(errors.join(''), /\[rejected\]/);
    assert.match(git(desired.remote, 'show', 'HEAD:' + release), new RegExp(successor));
    assert.match(select(old, digest('1')).stdout, /Source branch has advanced/);
  } finally {
    if (late && late.exitCode === null) late.kill();
    fs.rmSync(root, {recursive: true, force: true});
  }
});

test('a tagged release uses its historical selected digest after development advances', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-idp-release-'));
  try {
    const {source, desired, old, select} = fixture(root);
    const resolver = path.resolve(__dirname, '../charts/component/container/files/selected-release-digest.sh');
    const result = path.join(root, 'selected-digest');
    const resolveTag = revision => spawnSync('sh', [resolver], {
      env: {
        ...process.env, COMPONENT: 'stock', BUILD_ENVIRONMENT: 'integration',
        DESIRED_REPOSITORY: desired.remote, DESIRED_BRANCH: 'main',
        DIGEST_RESULT: result, TAGGED_REVISION: revision,
      },
      encoding: 'utf8',
    });

    assert.match(resolveTag(old).stderr, /no selected build digest/);
    assert.equal(select(old, digest('1')).status, 0);
    const successor = commit(source, 'source.txt', 'newer code');
    assert.equal(select(successor, digest('2')).status, 0);
    assert.equal(resolveTag(old).status, 0);
    assert.equal(fs.readFileSync(result, 'utf8'), digest('1'));
    assert.equal(resolveTag(successor).status, 0);
    assert.equal(fs.readFileSync(result, 'utf8'), digest('2'));

    git(desired.checkout, 'pull', '--ff-only');
    commit(desired, release, 'image:\n  digest: ' + digest('3') + '\n  sourceRevision: ' + old + '\n');
    assert.match(resolveTag(old).stderr, /Conflicting immutable selections/);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
});
