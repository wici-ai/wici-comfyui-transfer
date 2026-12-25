'use strict';
const path = require('node:path');
const assets = require('./assets.cjs');
const {randomUUID} = require('node:crypto');
const http = require('node:http');
const {createHmac, randomBytes, timingSafeEqual} = require('node:crypto');
const {library, route, LIMIT} = require('./workflows.cjs');

const HOST = '127.0.0.1';
const PORT = 8189;
const TUNNEL = 28189;

function allowed(req) {
  const host = HOST + ':' + req.socket.localPort;
  return req.headers.host === host && /^\/(?!\/)/.test(req.url) &&
    (!req.headers.origin || req.headers.origin === 'http://' + host);
}

// Verify the dedicated Box before granting its editor access to local files.
// No bearer credential or proof is sent to the page.
async function paired(port, secret, expected) {
  const nonce = randomBytes(32).toString('hex');
  const mac = prefix => createHmac('sha256', secret).update(prefix + nonce).digest('hex');
  const origin = 'http://' + HOST + ':' + port;
  const response = await fetch(origin + '/wici/transfer/workflow-proof', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: {'X-WiCi-Upload': '1', Authorization: 'Bearer ' + secret, Origin: origin, 'Sec-Fetch-Site': 'same-origin'},
    body: nonce + ':' + mac('wici-local:'),
  });
  if (!response.ok) { await response.body?.cancel(); return false; }
  const {proof, instance} = await response.json();
  if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof) ||
      !timingSafeEqual(Buffer.from(proof), Buffer.from(mac('wici-workflows:')))) return false;
  if (expected === undefined) return true;
  if (instance !== undefined) return instance === expected;
  // Older relays expose the pairing marker only on the dedicated endpoint.
  const marker = await fetch(origin + '/wici/transfer/instance', {
    headers: {Authorization:'Bearer '+secret}, redirect:'error', signal:AbortSignal.timeout(5000),
  });
  if (!marker.ok) { await marker.body?.cancel(); return false; }
  return (await marker.json()).instance === expected;
}

function forward(req, res, port, secret) {
  const upstream = http.request({host: HOST, port, path: req.url, method: req.method, headers: secret ? {...req.headers, authorization: 'Bearer ' + secret} : req.headers}, reply => {
    res.writeHead(reply.statusCode, reply.headers);
    reply.on('error', () => res.destroy());
    reply.pipe(res);
  });
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end('ComfyUI unavailable');
  });
  res.on('close', () => upstream.destroy());
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

function upgrade(req, client, head, port, sessions, secret) {
  if (!allowed(req) || !req.headers.origin || !/^\/(?:api\/)?ws(?:\?|$)/.test(req.url) ||
      req.headers.upgrade?.toLowerCase() !== 'websocket') return client.destroy();
  const upstream = http.request({host: HOST, port, path: req.url, headers: secret ? {...req.headers, authorization: 'Bearer ' + secret} : req.headers, agent: false});
  client.on('error', () => upstream.destroy());
  client.on('close', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  upstream.on('response', reply => {reply.resume(); client.destroy();});
  upstream.on('upgrade', (reply, socket, extra) => {
    sessions.add(client);
    client.once('close', () => sessions.delete(client));
    socket.on('error', () => client.destroy());
    socket.on('close', () => client.destroy());
    client.on('close', () => socket.destroy());
    const headers = Object.entries(reply.headers).map(([k,v]) => k + ': ' + v);
    client.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'));
    if (extra.length) client.write(extra);
    if (head.length) socket.write(head);
    socket.pipe(client).pipe(socket);
  });
  upstream.end();
}

async function readBody(req, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw Object.assign(Error('Request too large'), {status:413});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function stamp(data, secret) {
  const id = randomUUID();
  data.prompt_id = id;
  data.extra_data = {...data.extra_data,
    wici_ticket: createHmac('sha256', secret).update('editor:' + id).digest('hex')};
  for (const node of Object.values(data.prompt)) {
    if (['SaveImage','WiCiSaveImage'].includes(node.class_type)) {
      const prefix = node.inputs.filename_prefix || 'ComfyUI';
      if (typeof prefix === 'string') node.inputs.filename_prefix = 'wici-client/' + id + '/' + prefix;
    }
  }
}

function editor(root, secret, port = TUNNEL, client) {
  let current, run;
  const sessions = new Set();
  let openingUntil = 0;
  let checking;
  function disconnect() {
    openingUntil = 0;
    for (const socket of sessions) socket.destroy();
  }
  function verify() {
    return checking ??= paired(port, secret, client?.instance)
      .catch(() => false).then(ok => {
        if (!ok) disconnect();
        return ok;
      }).finally(() => { checking = undefined; });
  }
  const origin = 'http://' + HOST + ':' + port;
  const get = route => fetch(origin + route, {headers: {Authorization:'Bearer '+secret},redirect:'error',signal:AbortSignal.timeout(10000)});
  const server = http.createServer(async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
      res.end(JSON.stringify(value));
    };
    if (!allowed(req)) return send(403);
    // No cross-site subresources, persistent service workers, or ambient
    // form submissions to an authenticated extension route.
    if (client && (req.headers['service-worker'] ||
        ['cross-site','same-site'].includes(req.headers['sec-fetch-site']))) return send(403);
    if (client?.instance && !await verify()) return send(503);
    // A single native launch reservation spans both Infer views and the
    // delay before the browser establishes its editor WebSocket.
    if (client && req.url === '/wici/client/open-if-closed') {
      if (req.method !== 'POST' || req.headers.origin || req.headers['sec-fetch-site'] ||
          req.headers['x-wici-editor'] !== 'open') return send(403);
      if (sessions.size) return send(200, {action: 'existing'});
      if (Date.now() < openingUntil) return send(200, {action: 'opening'});
      openingUntil = Date.now() + 15000;
      return send(200, {action: 'open'});
    }
    try {
      const dir = typeof root === 'function' ? await root() : root;
      if (dir !== current) { run = library(dir); current = dir; }
      const input = path.join(dir, '..', 'input');
      const endpoint = req.url.split('?')[0].replace(/^\/api\//,'/');
      if (client && !['GET','HEAD'].includes(req.method) &&
          (!req.headers.origin || req.headers['sec-fetch-site'] !== 'same-origin')) return send(403);
      if (client && req.method === 'GET' && ['/wici/client/storage','/wici/client/models','/system_stats','/wici/transfer/instance'].includes(endpoint)) {
        if (!client.instance && !await verify()) return send(503);
        if (endpoint === '/wici/client/storage') {
          const r = await get('/wici/transfer/storage');
          if (!r.ok) {await r.body?.cancel(); return send(r.status);}
          return send(200, await r.json());
        }
        if (endpoint === '/wici/client/models') {
          const lists = await Promise.all(['diffusers','checkpoints','diffusion_models','upscale_models'].map(async kind => {
            const r = await get('/models/' + kind);
            if (!r.ok) {await r.body?.cancel();return [];}
            const items = await r.json();
            return Array.isArray(items) ? items : [];
          }));
          const diffusers = await get('/object_info/DiffusersLoader');
          if (diffusers.ok) {
            const info = await diffusers.json();
            const names = info.DiffusersLoader?.input?.required?.model_path?.[0];
            if (Array.isArray(names)) lists.unshift(names);
          } else await diffusers.body?.cancel();
          return send(200, [...new Set(lists.flat())]);
        }
        const r = await get(endpoint);
        if (!r.ok) return send(503);
        return send(200, {...await r.json(),wici_remote:true});
      }
      if (client && ['POST','PUT'].includes(req.method) &&
          (endpoint === '/prompt' || endpoint === '/upload/image' || endpoint.startsWith('/wici/transfer/uploads'))) {
        if (!req.headers.origin || req.headers['sec-fetch-site'] !== 'same-origin') return send(403);
        if (!client.instance && !await verify()) return send(503);
        if (endpoint === '/prompt') {
          const data = JSON.parse((await readBody(req,LIMIT)).toString());
          if (!data.prompt || typeof data.prompt !== 'object') return send(400);
          await assets.restore(input,data.prompt,client.request);
          stamp(data,secret);
          const r = await fetch(origin+'/prompt',{method:'POST',redirect:'error',
            headers:{'Content-Type':'application/json',Authorization:'Bearer '+secret},body:JSON.stringify(data)});
          return send(r.status,await r.json());
        }
        if (endpoint === '/upload/image') {
          const contentType = req.headers['content-type'];
          const form = await new Response(await readBody(req,64*1024*1024),{headers:{'Content-Type':contentType}}).formData();
          const file = form.get('image');
          if (!file || !assets.valid(file.name) || (form.get('type') || 'input') !== 'input') return send(400);
          const asset = await assets.publish(input,file.name,async tmp =>
            require('node:fs/promises').writeFile(tmp,new Uint8Array(await file.arrayBuffer()),{flag:'wx',flush:true}));
          await assets.send(asset,client.request);
          return send(200,{name:asset.name,subfolder:'wici/'+asset.key,type:'input'});
        }
        if (!/^\/wici\/transfer\/uploads(?:\/[a-f0-9]{64}\/\d+)?$/.test(endpoint)) return send(400);
        const body = await readBody(req,1048576);
        const r = await client.request(endpoint.slice('/wici/transfer'.length),{method:req.method,body});
        const state = await r.json();
        if (state.image) {
          await assets.mirror(input,state,q=>get('/view?'+q));
          await client.request('/retained/'+state.key,{method:'POST'});
        }
        return send(200,state);
      }
      // Receipt and retention mutations belong only to the receiver.
      if (client && decodeURIComponent(endpoint).replace(/^\/api\//, '/').startsWith('/wici/transfer/')) {
        return send(403);
      }
      const op = route(req.url, req.method);
      if (!op) return forward(req, res, port, client && secret);
      if (req.headers['sec-fetch-site'] !== 'same-origin' ||
          (req.method !== 'GET' && !req.headers.origin)) return send(403);
      if (req.headers['content-encoding'] || Number(req.headers['content-length']) > LIMIT) return send(413);
      if (!client?.instance && !await verify()) return send(503, {error:'Box pairing unavailable'});
      if (req.method === 'POST' && !op.to) {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > LIMIT) return send(413);
          chunks.push(chunk);
        }
        op.body = Buffer.concat(chunks);
      }
      const result = await run(op);
      send(result === undefined ? 204 : 200, result);
    } catch (e) {
      if (e.status === 507) return send(507, {error: {type:'storage_full',
        message:'Box storage is low. Reconnect Windows to save pending results or free space on the Box.'},node_errors:{}});
      if (client) console.error('Editor error',e.code || e.name);
      const status = e.status || (e.code === 'ENOENT' ? 404 : e.code === 'EEXIST' ? 409 :
        e instanceof SyntaxError || e instanceof URIError ? 400 : 500);
      send(status, {error:e.status ? e.message : 'Workflow request failed'});
    }
  });
  server.on('pairing-lost', disconnect);
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (client?.instance && !await verify()) return socket.destroy();
    if (!socket.destroyed) upgrade(req, socket, head, port, sessions, client && secret);
  });
  return server;
}
module.exports = {editor, PORT, TUNNEL, paired, stamp};
