// Run on a paired Windows host with Infer's Node executable and active tunnel.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {join} = require('node:path');
const {once} = require('node:events');
const {editor,paired} = require('../windows/proxy.cjs');
const http = require('node:http');
const {randomBytes} = require('node:crypto');

async function check() {
  const [scope, foreignId, digest] = process.argv.slice(2);
  assert.match(scope, /^[0-9a-f]{16,64}$/);
  const prefix = join(require('node:os').homedir(), '.ssh', 'wici-comfy', scope);
  const profile = JSON.parse(fs.readFileSync(prefix+'.json','utf8'));
  const secret = fs.readFileSync(prefix+'.receiver','ascii').trim();
  const port = profile.tunnelPort;
  assert.ok(Number.isInteger(port));
  const live = await fetch('http://127.0.0.1:'+profile.port+'/wici/transfer/instance');
  assert.equal((await live.json()).instance,profile.instance);
  const client = {instance:profile.instance};
  const server = editor(require('node:os').tmpdir(),secret,port,client);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:'+server.address().port;
  const socket = () => new Promise((resolve,reject)=>{
    const req = http.get(origin+'/ws',{headers:{Origin:origin,Connection:'Upgrade',Upgrade:'websocket',
      'Sec-WebSocket-Key':randomBytes(16).toString('base64'),'Sec-WebSocket-Version':'13'}});
    req.on('upgrade',(_,s)=>resolve(s));
    req.on('error',e=>e.code==='ECONNRESET'?resolve(null):reject(e));
    req.setTimeout(90000,()=>req.destroy(new Error('WebSocket timeout')));
  });
  try {
    assert.equal(await paired(port,secret,profile.instance),true);
    assert.equal((await fetch(origin+'/api/queue')).status,200);
    const ws = await socket();
    assert.ok(ws);
    ws.on('error',()=>{});
    const closed = new Promise(resolve=>ws.once('close',resolve));
    ws.resume();
    client.instance = randomBytes(16).toString('hex');
    assert.equal(await paired(port,secret,client.instance),false,'wrong marker accepted');
    assert.equal((await fetch(origin+'/history')).status,503);
    assert.equal(await socket(),null);
    await Promise.race([closed,require('node:timers/promises').setTimeout(5000,null,{ref:false}).then(()=>assert.fail('old socket retained'))]);
    client.instance = profile.instance;
    assert.equal((await fetch(origin+'/api/queue')).status,200);
    if (foreignId) {
      assert.match(foreignId,/^[a-f0-9]{64}$/);
      assert.match(digest,/^[a-f0-9]{64}$/);
      const base = 'http://127.0.0.1:'+port+'/wici/transfer/';
      const headers = {Authorization:'Bearer '+secret};
      assert.equal((await fetch(base+'file/'+foreignId,{headers})).status,404);
      assert.equal((await fetch(base+'ack/'+foreignId+'/'+digest,{headers,method:'POST'})).status,409);
      console.log('foreign download and acknowledgement rejected');
    }
    console.log('paired HTTP, WebSocket, mismatch, reconnect passed');
  } finally {
    server.close();
  }
}
check().then(()=>process.exit(0),e=>{console.error(e.message); process.exit(1)});
