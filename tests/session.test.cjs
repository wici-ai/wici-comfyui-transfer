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

test('accepts only the pinned editor upgrade, rejects a non-upgrade and malformed identity', async t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'editor-tls-'));
  t.after(() => fs.rmSync(folder,{recursive:true,force:true}));
  const file = name => path.join(folder,name);
  fs.writeFileSync(file('cert.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=DNS:host.wici.box\n');
  require('node:child_process').execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes',
    '-config',file('cert.cnf'),'-keyout',file('key'),'-out',file('cert'),'-days','1','-subj','/CN=host.wici.box'],{stdio:'ignore'});
  const caPem = fs.readFileSync(file('cert'),'utf8');
  const server = require('node:https').createServer({key:fs.readFileSync(file('key')),cert:caPem});
  const sockets = new Set();
  server.on('upgrade', (req,socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    assert.equal(req.url,'/v1/device/app-packages/comfyui/editor');
    assert.equal(req.headers.upgrade,'wici-comfy-v1');
    assert.equal(socket.getProtocol(),'TLSv1.3');
    const auth = req.headers.authorization;
    if (auth === 'Bearer rejected') return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
    const instance = auth === 'Bearer mismatch' ? 'short' : 'a'.repeat(32);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: wici-comfy-v1\r\n' +
      'X-WiCi-Instance: ' + instance + '\r\nX-WiCi-Receiver: ' + 'b'.repeat(64) + '\r\n\r\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {for (const socket of sockets) socket.destroy(); server.close();});
  const open = (token,ca=caPem) => connectEditor({host:'127.0.0.1',caPem:ca,token},server.address().port);
  await assert.rejects(open('bad token'),/verified session/);
  await assert.rejects(open('no-trust','-----BEGIN CERTIFICATE-----'),/unavailable/);
  await assert.rejects(open('rejected'),/unavailable/);
  await assert.rejects(open('mismatch'),/unavailable/);
  const connected = await open('verified');
  assert.equal(connected.instance,'a'.repeat(32));
  assert.equal(connected.key,'b'.repeat(64));
  connected.socket.destroy();
});

test('a failed upstream connection never accepts editor data', async t => {
  let first = true;
  const relay = await localEditor({}, async () => {
    if (!first) throw Error('session expired');
    first = false;
    return {instance:'a'.repeat(32), key:'b'.repeat(64), socket:new net.Socket()};
  });
  t.after(() => relay.listener.close());
  const client = net.connect(relay.tunnelPort,'127.0.0.1');
  const closed = once(client,'close');
  await closed;
  assert.equal(client.bytesRead,0);
});

test('Infer stdin exits cleanly when closed and rejects invalid input without disclosing it', async () => {
  const {spawnSync} = require('node:child_process');
  const modulePath = require.resolve('../windows/session.cjs');
  const code = "require(process.argv[1]).fromInfer().catch(()=>process.exit(2))";
  for (const [input, status] of [['',0], ['{"token":"session-test-secret"}\n',2]]) {
    const child = spawnSync(process.execPath,['-e',code,modulePath],{input,encoding:'utf8',timeout:5000});
    assert.equal(child.status,status);
    assert.equal(child.stdout + child.stderr,'');
  }
});
