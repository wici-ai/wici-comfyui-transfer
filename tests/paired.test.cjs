const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {createHmac} = require('node:crypto');
const {stamp} = require('../windows/proxy.cjs');
const {restore, publish, id, valid} = require('../windows/assets.cjs');

test('only the local proxy supplies job identity and an editor ticket', () => {
  const job = {prompt_id: 'reused', extra_data:{wici_ticket:'browser', extra_pnginfo:{workflow:{nodes:[]}}},
    prompt:{7:{class_type:'SaveImage', inputs:{filename_prefix:'demo'}}}};
  stamp(job,'key');
  assert.notEqual(job.prompt_id,'reused');
  assert.equal(job.extra_data.wici_ticket, createHmac('sha256','key').update('editor:'+job.prompt_id).digest('hex'));
  assert.deepEqual(job.extra_data.extra_pnginfo.workflow.nodes, []);
  assert.equal(job.prompt[7].inputs.filename_prefix,'wici-client/'+job.prompt_id+'/demo');
});

test('an empty second Box can receive both native and WiCi images from the PC', async t => {
  const root = await fs.mkdtemp(join(tmpdir(),'paired-input-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const bytes = Buffer.from('asset');
  const save = name => publish(root,name,tmp => fs.writeFile(tmp,bytes));
  const one = await save('sample.png');
  assert.equal((await save('sample.png')).key,one.key);
  assert.notEqual((await save('Sample.png')).key,one.key);
  assert.notEqual((await save('copy.png')).key,one.key);
  for (const name of ['../image.png','C:\\temp.jpg','AUX.png','x.png:stream']) assert.equal(valid(name),false);
  let transfers = 0;
  const request = async (url,opts) => {
    if (url === '/uploads') {
      assert.equal(id(JSON.parse(opts.body)),one.key);
      return Response.json({key:one.key,offset:0});
    }
    if(url === '/retained/'+one.key) return new Response(null,{status:204});
    assert.equal(url,'/uploads/'+one.key+'/0');
    assert.deepEqual(opts.body,bytes);
    transfers++;
    return Response.json({key:one.key,offset:bytes.length,image:'sample.png ['+one.key+']'});
  };
  const graph = {
    1: {class_type:'LoadImage',inputs:{image:'wici/'+one.key+'/sample.png'}},
    2: {class_type:'WiCiLoadImage',inputs:{image:'sample.png ['+one.key+']'}},
  };
  await restore(root,graph,request);
  assert.equal(transfers,2);
  await fs.writeFile(one.file,'modified');
  await assert.rejects(restore(root,graph,request), /changed/);
});

test('managed receiver rejects a replacement directory until the original marker is found', async t => {
  const {checkWorkspace} = require('../windows/receiver.cjs');
  const parent = await fs.mkdtemp(join(tmpdir(), 'wici-workspace-'));
  t.after(() => fs.rm(parent, {recursive:true,force:true}));
  const root = join(parent,'ComfyUI');
  const moved = join(parent,'moved folder');
  const marker = 'b'.repeat(32);
  await fs.mkdir(root);
  await fs.writeFile(join(root,'.wici-workspace'),marker);
  await checkWorkspace(root,marker);
  await fs.rename(root,moved);
  await assert.rejects(checkWorkspace(root,marker), {code:'ENOENT'});
  await fs.mkdir(root);
  await fs.writeFile(join(root,'.wici-workspace'),'a'.repeat(32));
  await assert.rejects(checkWorkspace(root,marker), /original/);
  await checkWorkspace(moved,marker);
});

test('only one native launch can reserve a window and active editor sockets block duplicates', async t => {
  const {editor} = require('../windows/proxy.cjs');
  const http = require('node:http');
  const {once} = require('node:events');
  const upstream = http.createServer();
  upstream.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    socket.on('error', () => {});
    t.after(() => socket.destroy());
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const server = editor(tmpdir(), 'key', upstream.address().port, {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {server.close(); upstream.close();});
  const origin = 'http://127.0.0.1:' + server.address().port;
  const reserve = () => fetch(origin + '/wici/client/open-if-closed', {
    method:'POST', headers:{'X-WiCi-Editor':'open'},
  }).then(r => r.json()).then(r => r.action);
  const claims = await Promise.all(Array.from({length: 10}, reserve));
  assert.equal(claims.filter(action => action === 'open').length, 1);
  assert.equal(claims.filter(action => action === 'opening').length, 9);
  const req = http.get(origin + '/ws', {headers:{Origin:origin, Connection:'Upgrade', Upgrade:'websocket'}});
  const [,socket] = await once(req, 'upgrade');
  t.after(() => socket.destroy());
  assert.equal(await reserve(), 'existing');
});

test('browser cannot acknowledge a delivery or assert a local copy via the receiver', async t => {
  const {editor} = require('../windows/proxy.cjs');
  const server = editor(tmpdir(), 'key', 1, {});
  server.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  for (const route of ['ack/one/two', 'retained/key', 'pending', 'file/id', 'storage']) {
    const result = await fetch(origin + '/wici/transfer/' + route, {method: 'POST'});
    assert.equal(result.status, 403);
  }
});

test('a paired proxy rejects foreign browser contexts before contacting the tunnel', async t => {
  const {editor} = require('../windows/proxy.cjs');
  const server = editor('/unused','a'.repeat(64),1,{});
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/custom_nodes';
  for (const h of [{'Sec-Fetch-Site':'same-site'}, {'Sec-Fetch-Site':'cross-site'},
                    {'Service-Worker':'script'}]) {
    const reply = await fetch(url,{headers:h});
    assert.equal(reply.status,403);
  }
  assert.equal((await fetch(url,{method:'POST'})).status,403);
});

test('a paired editor fails closed when its tunnel is unavailable', async t => {
  const {editor} = require('../windows/proxy.cjs');
  const {once} = require('node:events');
  const {randomBytes} = require('node:crypto');
  const http = require('node:http');
  const server = editor(tmpdir(), randomBytes(32).toString('hex'), 1,
    {instance:randomBytes(16).toString('hex')});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:'+server.address().port;
  assert.equal((await fetch(origin+'/history')).status,503);
  const upgrade = http.get(origin+'/ws', {headers:{Origin:origin,Connection:'Upgrade',Upgrade:'websocket'}});
  await assert.rejects(once(upgrade,'upgrade'),{code:'ECONNRESET'});
});
