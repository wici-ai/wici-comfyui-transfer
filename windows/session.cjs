'use strict';
// One device session, held only by the Infer child. Never pass it to the
// browser, ComfyUI, arguments, environment or workspace files.
const https = require('node:https');
const net = require('node:net');
const {once} = require('node:events');

function connectEditor({host, caPem, token}, port = 8787) {
  return new Promise((resolve, reject) => {
    if (!net.isIPv4(host) || typeof caPem !== 'string' || !caPem.includes('BEGIN CERTIFICATE') ||
        typeof token !== 'string' || !/^[^\s,]+$/.test(token)) throw Error('Missing verified session');
    const request = https.request({
      host, port, servername:'host.wici.box', ca:caPem, minVersion:'TLSv1.3',
      rejectUnauthorized:true, agent:false, path:'/v1/device/app-packages/comfyui/editor',
      headers:{Host:'host.wici.box:' + port, Connection:'Upgrade', Upgrade:'wici-comfy-v1', Authorization:'Bearer ' + token},
    });
    const timer = setTimeout(() => request.destroy(Error('Editor timeout')), 10000);
    const fail = () => {clearTimeout(timer); reject(Error('Box editor unavailable'));};
    request.once('error', fail);
    request.once('response', response => {response.destroy(); fail();});
    request.once('upgrade', (reply, socket, head) => {
      clearTimeout(timer);
      const instance = reply.headers['x-wici-instance'];
      const key = reply.headers['x-wici-receiver'];
      if (reply.statusCode !== 101 || reply.headers.upgrade !== 'wici-comfy-v1' || head.length ||
          !/^[0-9a-f]{32}$/.test(instance) || !/^[0-9a-f]{64}$/.test(key)) {
        socket.destroy();
        return fail();
      }
      socket.on('error', () => socket.destroy());
      resolve({socket, instance, key});
    });
    request.end();
  });
}

async function localEditor(session, connect = connectEditor) {
  const {socket, instance, key} = await connect(session);
  socket.destroy();
  const listener = net.createServer(local => {
    local.on('error', () => local.destroy());
    connect(session).then(remote => {
      if (local.destroyed || remote.instance !== instance || remote.key !== key) {
        remote.socket.destroy();
        local.destroy();
        return;
      }
      remote.socket.once('close', () => local.destroy());
      local.once('close', () => remote.socket.destroy());
      remote.socket.pipe(local).pipe(remote.socket);
    }, () => local.destroy());
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {listener, instance, key, tunnelPort: listener.address().port};
}

async function fromInfer() {
  process.stdin.once('end', () => process.exit(0));
  const lines = require('node:readline').createInterface({input:process.stdin});
  const [line] = await once(lines, 'line');
  const session = JSON.parse(line);
  return localEditor(session);
}

module.exports = {connectEditor, localEditor, fromInfer};
