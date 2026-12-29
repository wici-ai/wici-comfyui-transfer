const {test} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const net = require('node:net');
const {localEditor, connectEditor} = require('../windows/session.cjs');

test('requires a pinned session', async () => {
  for (const session of [{}, {host:'127.0.0.1',token:'x'}]) {
    await assert.rejects(connectEditor(session), /verified session/);
  }
});

test('relay closes on a changed workspace before forwarding any editor data', async t => {
  const server = net.createServer(socket => socket.pipe(socket));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  let instance = 'a'.repeat(32);
  const relay = await localEditor({}, async () => ({
    instance, key:'b'.repeat(64),socket:net.connect(server.address().port,'127.0.0.1'),
  }));
  t.after(() => relay.listener.close());
  const request = () => net.connect(relay.tunnelPort,'127.0.0.1');
  const first = request();
  first.write('editor');
  assert.equal(String((await once(first,'data'))[0]),'editor');
  first.destroy();
  instance = 'c'.repeat(32);
  const next = request();
  let exposed = false;
  next.on('data', () => {exposed = true;});
  next.write('another workspace');
  await once(next,'close').catch(error => assert.equal(error.code, 'ECONNRESET'));
  assert.equal(exposed,false);
});
