const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const {once} = require('node:events');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {promisify} = require('node:util');
const execFile = promisify(require('node:child_process').execFile);
const {claimOrigin} = require('../windows/receiver.cjs');

async function fixture(t, port) {
  const cwd = await fs.mkdtemp(join(tmpdir(), 'wici-editor-'));
  t.after(() => fs.rm(cwd, {recursive:true, force:true}));
  const config = join(cwd, '.ssh', 'wici-comfy');
  await fs.mkdir(config, {recursive:true});
  const scope = 'b'.repeat(64);
  const profile = {host:'127.0.0.1', instance:'c'.repeat(32), port, tunnelPort:28189};
  const file = join(config, scope + '.json');
  await fs.writeFile(file, JSON.stringify(profile));
  await fs.writeFile(join(config, scope + '.receiver'), 'd'.repeat(64));
  return {
    config, scope, profile,
    read: async () => JSON.parse(await fs.readFile(file, 'utf8')),
    start: (reserved = '') => execFile(process.execPath, [
      '--require', require.resolve('./fixtures/receiver-startup.cjs'),
      require.resolve('../windows/receiver.cjs'), scope,
    ], {cwd, timeout:10000, env:{...process.env, ...(process.platform === 'win32' ? {} : {SystemRoot:cwd}), TEST_RESERVED_PORT:reserved}}),
  };
}

test('busy editor port is replaced in the profile and reused on restart', async t => {
  const busy = net.createServer();
  busy.listen(0, '127.0.0.1');
  await once(busy, 'listening');
  t.after(() => busy.close());
  const f = await fixture(t, busy.address().port);
  await f.start();
  const saved = await f.read();
  assert.notEqual(saved.port, f.profile.port);
  assert.notEqual(saved.port, saved.tunnelPort);
  assert.ok(saved.port >= 49152 && saved.port <= 65535);
  assert.deepEqual(saved, {...f.profile, port:saved.port});
  assert.equal(await claimOrigin(f.config, saved.port, f.scope, 'e'.repeat(32)), false);
  await f.start();
  assert.deepEqual(await f.read(), saved);
});

test('an exhausted port search leaves the profile and previous owner intact', async t => {
  const f = await fixture(t, 51819);
  const previous = 'a'.repeat(32);
  assert.equal(await claimOrigin(f.config, f.profile.port, f.scope, previous), true);
  await assert.rejects(f.start(String(f.profile.port)), /No private editor port available/);
  assert.deepEqual(await f.read(), f.profile);
  assert.equal(await claimOrigin(f.config, f.profile.port, f.scope, previous), true);
});

test('invalid origin claims never create a reservation', async t => {
  const f = await fixture(t, 51820);
  for (const port of [0, 1023, 8188, 65536, 1234.5]) {
    assert.equal(await claimOrigin(f.config, port, f.scope, f.profile.instance), false);
  }
  assert.equal(await claimOrigin(f.config, f.profile.port, 'invalid', f.profile.instance), false);
  assert.equal(await claimOrigin(f.config, f.profile.port, f.scope, 'invalid'), false);
  await assert.rejects(fs.stat(join(f.config, 'editor-origins')), {code:'ENOENT'});
});

test('a redirected origin store is rejected before writing any claims', async t => {
  const f = await fixture(t, 51821);
  const other = join(f.config, 'other');
  await fs.mkdir(other);
  await fs.symlink(other, join(f.config, 'editor-origins'), 'junction');
  await assert.rejects(claimOrigin(f.config, f.profile.port, f.scope, f.profile.instance),
    /Invalid origin store/);
  assert.deepEqual(await fs.readdir(other), []);
});

test('Infer mode requires a scope and a verified session before accessing a profile', async t => {
  const cwd = await fs.mkdtemp(join(tmpdir(), 'wici-no-session-'));
  t.after(() => fs.rm(cwd, {recursive:true, force:true}));
  const launch = scope => {
    const {spawnSync} = require('node:child_process');
    return spawnSync(process.execPath,[require.resolve('../windows/receiver.cjs'),scope,'--infer-session'],
      {cwd, input:'{"host":"127.0.0.1","token":"untrusted"}\n', encoding:'utf8',timeout:5000});
  };
  for (const [scope, error] of [['', /Missing Infer scope/], ['f'.repeat(64), /Missing verified session/]]) {
    const child = launch(scope);
    assert.equal(child.status,1);
    assert.match(child.stderr,error);
    assert.doesNotMatch(child.stderr,/untrusted|ENOENT/);
    assert.equal(child.stdout,'');
  }
  assert.deepEqual(await fs.readdir(cwd),[]);
});
