// One Windows user, one authenticated tunnel, one dedicated ComfyUI instance.
'use strict';
const fs = require('node:fs');
const {stat, lstat, link, unlink, open, mkdir, readFile} = fs.promises;
const path = require('node:path');
const {createHash} = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const {setTimeout: delay} = require('node:timers/promises');
const net = require('node:net');

const hex = /^[a-f0-9]{64}$/;
function filename(entry) {
  const {name, id, sha256, size} = entry;
  if (!hex.test(id) || !hex.test(sha256) || !Number.isSafeInteger(size) || size <= 0 ||
      typeof name !== 'string' || name.length > 170 || /[\x00-\x1f<>:"/\\|?*]/.test(name) ||
      /^(?:\.|(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *\.)/i.test(name) ||
      !/\.(?:png|jpe?g|webp|gif|avif|mp4|mkv|webm|mov|wav|flac|mp3|ogg|m4a|opus)$/i.test(name)) {
    throw Error('Invalid output metadata');
  }
  return name;
}

async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function matches(file, entry) {
  const meta = await info(file);
  if (!meta?.isFile() || meta.size !== entry.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === entry.sha256;
}

async function receive(entry, folder, request) {
  const name = filename(entry);
  const part = path.join(folder, '.wici-' + entry.id + '.part');
  const parsed = path.parse(name);
  let target = path.join(folder, name);
  // A previous attempt can have committed the complete file before losing the ACK.
  if (await info(target) && !await matches(target, entry)) {
    target = path.join(folder, parsed.name + '-' + entry.id.slice(0, 12) + parsed.ext);
  }
  if (!await matches(target, entry)) {
    if (await info(target)) throw Error('Destination conflict');
    const prior = await info(part);
    if (prior && (!prior.isFile() || prior.nlink !== 1)) throw Error('Invalid staging file');
    let offset = prior?.size ?? 0;
    if (offset > entry.size) { await unlink(part); offset = 0; }
    if (offset < entry.size) {
      const response = await request('/file/' + entry.id, {
        headers: offset ? {Range: 'bytes=' + offset + '-'} : {},
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
      if (response.status === 200) offset = 0;
      else if (response.status !== 206 ||
               response.headers.get('content-range') !== 'bytes ' + offset + '-' + (entry.size - 1) + '/' + entry.size)
        throw Error('Unexpected download range');
      if (Number(response.headers.get('content-length')) !== entry.size - offset)
        throw Error('Unexpected output size');
      await pipeline(response.body, fs.createWriteStream(part, {flags: offset ? 'a' : 'w', flush: true}));
    }
    if (!await matches(part, entry)) {
      await unlink(part);
      throw Error('SHA-256 mismatch');
    }
    // NTFS hard link publishes a complete file and fails if the destination already exists.
    await link(part, target);
  }
  if (await info(part)) await unlink(part);
  await request('/ack/' + entry.id + '/' + entry.sha256, {method: 'POST'});
  return target;
}

async function checkWorkspace(root, workspaceId) {
  if (!/^[0-9a-f]{32}$/.test(workspaceId) ||
      (await readFile(path.join(root,'.wici-workspace'),'utf8')).trim() !== workspaceId)
    throw Error('Locate the original ComfyUI workspace');
}

// A stale tab keeps its origin even after the receiver exits. Never reuse
// that origin for a different pairing, including OS-assigned fallback ports.
async function claimOrigin(config, port, scope, instance) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8188 ||
      !/^[a-f0-9]{16,64}$/.test(scope) || !/^[a-f0-9]{32}$/.test(instance)) return false;
  const folder = path.join(config, 'editor-origins');
  await mkdir(folder, {recursive:true});
  if (!(await lstat(folder)).isDirectory()) throw Error('Invalid origin store');
  const marker = path.join(folder, String(port));
  const owner = createHash('sha256').update(scope + ':' + instance).digest('hex');
  try {
    await fs.promises.writeFile(marker, owner, {flag:'wx',mode:0o600});
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return (await lstat(marker)).isFile() && (await readFile(marker,'utf8')) === owner;
  }
}

async function main() {
  const scope = process.argv[2] || '';
  if (scope && !/^[a-f0-9]{16,64}$/.test(scope)) throw Error('Invalid device scope');
  const config = path.join(require('node:os').homedir(), '.ssh', 'wici-comfy');
  const prefix = path.join(config, scope);
  const viaInfer = process.argv[3] === '--infer-session';
  if (viaInfer && !scope) throw Error('Missing Infer scope');
  const relay = viaInfer ? await require('./session.cjs').fromInfer() : null;
  const profile = relay ? {port: require('node:crypto').randomInt(49152,65536),
    instance:relay.instance, tunnelPort:relay.tunnelPort} : scope ? JSON.parse(await readFile(prefix + '.json','utf8')) : null;
  // Task Scheduler can stop the hidden shell without terminating its children.
  // Release the lock even during a stalled download. The partial file is resumable.
  if (process.platform === 'win32') {
    const parent = process.ppid;
    setInterval(() => {
      try { process.kill(parent, 0); }
      catch (error) { if (error.code === 'ESRCH') process.exit(0); }
    }, 1000).unref();
    const lock = net.createServer(socket => socket.destroy());
    const pipe = '\\\\.\\pipe\\wici-comfy-' + createHash('sha256').update(__dirname.toLowerCase() + scope).digest('hex');
    for (let i = 0; ; i++) {
      try {
        await new Promise((resolve, reject) => {
          lock.once('error', reject);
          lock.listen(pipe, () => { lock.off('error', reject); resolve(); });
        });
        break;
      } catch (error) {
        if (error.code !== 'EADDRINUSE' || i >= 4) throw error;
        await delay(500);
      }
    }
  }
  const managed = viaInfer || process.argv[3] === '--managed';
  if (managed && !profile) throw Error('Missing device profile');
  const installRoot = path.resolve(__dirname, '..');
  let root;
  async function storage() {
    let next = installRoot, workspaceId;
    if (scope) {
      const raw = await readFile(path.join(config,'storage.json'),'utf8').catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (raw) {
        ({root: next, workspaceId} = JSON.parse(raw));
        if (!/^[A-Za-z]:[\\/]/.test(next) || !path.isAbsolute(next)) throw Error('Local storage required');
      }
    }
    // A moved library must not turn into a new, empty library at the old path.
    if (managed || workspaceId) await checkWorkspace(next, workspaceId);
    if (root === next) return;
    for (const sub of ['workflows','input','output','output/images','output/videos','output/audio']) {
      const dir = path.join(next,sub);
      await mkdir(dir,{recursive:true});
      if (!(await lstat(dir)).isDirectory()) throw Error('Invalid storage directory');
    }
    root = next;
  }
  await storage();
  const status = async message => {
    if (!scope || viaInfer) return;
    await fs.promises.writeFile(prefix + '.status.json', JSON.stringify({message,root,managed,time:Date.now()}));
  };
  const keyPath = scope ? prefix + '.receiver' :
    path.join(process.env.LOCALAPPDATA, 'WiCi Infer', 'ComfyTransfer', 'receiver.key');
  const key = relay?.key ?? (await readFile(keyPath, 'ascii')).trim();
  if (!hex.test(key)) throw Error('Receiver key missing');
  const {editor, PORT, TUNNEL: defaultTunnel, paired} = require('./proxy.cjs');
  const TUNNEL = profile?.tunnelPort ?? defaultTunnel;
  let tunnel;
  if (profile && !viaInfer) {
    if (net.isIPv4(profile.host) === false || !/^[0-9a-f]{32}$/.test(profile.instance) ||
        ![profile.port,TUNNEL].every(p => Number.isInteger(p) && p > 1023 && p < 65536 && p !== 8188))
      throw Error('Invalid tunnel configuration');
    const start = () => {
      tunnel = require('node:child_process').spawn(path.join(process.env.SystemRoot,'System32','OpenSSH','ssh.exe'),
        ['-F','none','-NT','-o','BatchMode=yes','-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes',
         '-o','UserKnownHostsFile="' + prefix.replace(/\\/g,'/') + '.hosts"',
         '-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2',
         '-o','ConnectTimeout=8','-i',prefix+'.tunnel','-L','127.0.0.1:'+TUNNEL+':127.0.0.1:8189',
         'wici@'+profile.host],{windowsHide:true,stdio:'ignore'});
      tunnel.on('error',e => console.error(e.code));
      tunnel.once('close',() => { files.emit('pairing-lost'); setTimeout(start,5000); });
    };
    start();
    process.on('exit',() => tunnel?.kill());
  }
  const files = editor(async () => {
    if (managed) await storage();
    return path.join(root,'workflows');
  }, key, TUNNEL, profile ? {request, instance:profile.instance} : null);
  const listen = p => new Promise((resolve,reject) => {
    files.once('error',reject);
    files.listen(p,'127.0.0.1',() => {files.off('error',reject); resolve();});
  });
  if (!profile) await listen(PORT);
  else {
    let selected;
    for (let i = 0; i < 32; i++) {
      const p = i ? require('node:crypto').randomInt(49152,65536) : profile.port;
      if (p === TUNNEL || !await claimOrigin(config,p,scope,profile.instance)) continue;
      try {
        await listen(p);
        selected = p;
        break;
      } catch (e) {
        if (e.code !== 'EADDRINUSE') throw e;
      }
    }
    if (!selected) throw Error('No private editor port available');
  }
  if (viaInfer) {
    if (!await paired(TUNNEL, key, profile.instance)) throw Error('Workspace identity mismatch');
    console.log('editor-ready ' + files.address().port + ' ' + profile.instance);
  } else if (profile && files.address().port !== profile.port) {
    profile.port = files.address().port;
    await fs.promises.writeFile(prefix+'.json.new',JSON.stringify(profile),{flag:'wx'});
    await fs.promises.rename(prefix+'.json.new',prefix+'.json');
  }
  async function request(route, options = {}) {
    const response = await fetch('http://127.0.0.1:' + TUNNEL + '/wici/transfer' + route, {
      signal: AbortSignal.timeout(10000), ...options, redirect: 'error',
      headers: {...options.headers, Authorization: 'Bearer ' + key, 'Accept-Encoding': 'identity'},
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(Error('Transfer HTTP ' + response.status), {status: response.status});
    }
    return response;
  }
  let after = 0, backoff = 3000;
  for (;;) {
    try {
      await storage();
      if (profile && !await paired(TUNNEL,key,profile.instance).catch(() => false)) {
        files.emit('pairing-lost');
        throw Error('Pairing failed');
      }
      const items = await (await request('/pending?after=' + after)).json();
      if (!Array.isArray(items)) throw Error('Invalid response');
      await status(items.length ? 'Saving results…' : 'Connected');
      let failed = false;
      for (const entry of items) {
        try {
          const kind = /\.(mp4|mkv|webm|mov)$/i.test(entry.name) ? 'videos' :
            /\.(wav|flac|mp3|ogg|m4a|opus)$/i.test(entry.name) ? 'audio' : 'images';
          const folder = path.join(root, 'output', profile ? kind : '');
          await receive(entry, folder, request);
          console.log(new Date().toISOString(), 'saved', entry.id.slice(0, 12), entry.size);
        } catch (error) {
          failed = true;
          console.error(new Date().toISOString(), 'retry', error.code || error.message);
        }
      }
      after = items.length === 32 ? items.at(-1).cursor : 0;
      if (failed) throw Error('Waiting to retry incomplete transfers');
      backoff = 3000;
      await delay(after ? 50 : 3000);
    } catch (error) {
      console.error(new Date().toISOString(), error.code || error.message);
      await status('Waiting to reconnect or retry');
      await delay(backoff);
      backoff = Math.min(10000, backoff * 2);
    }
  }
}
module.exports = {receive, filename, checkWorkspace, claimOrigin};
if (require.main === module) main().catch(error => {console.error(error.message); process.exit(1);});
