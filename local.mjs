// Local model servers stay bound to loopback. Each gets a private Bridge key,
// a separate result store and a fixed allowlist. The client never selects a host.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { join, isAbsolute, resolve, dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ComputerTasks, streamDeadline } from './tasks.mjs';

export const defaults = { ollama: 11434, lmstudio: 1234, llamacpp: 8080, vllm: 8000, sglang: 30000,
  mlx: 8080, omlx: 8000, jan: 1337, localai: 8080, xinference: 9997, openai: 8080 };
export function services(value = 'strata') {
  const names = [...new Set(value.toLowerCase().split(',').map(x => x.trim()))];
  if (names.some(n => n !== 'strata' && !Object.hasOwn(defaults,n))) {
    throw new Error('Choose from strata, ' + Object.keys(defaults).join(', '));
  }
  return names;
}
export function settingsForLocal(env, old, config, home) {
  const names = services(env.TAPMYAI_SERVICES ?? old.TAPMYAI_SERVICES);
  const taken = new Set([+config.STRATA_BRIDGE_PORT]);
  if (names.includes('strata')) {
    taken.add(+config.STRATA_API_PORT);
    taken.add(+config.STRATA_PORT);
  }
  const result = { TAPMYAI_SERVICES: names.join(',') };
  const optIn = env.TAPMYAI_MODEL_DOWNLOADS ?? old.TAPMYAI_MODEL_DOWNLOADS;
  if (optIn && optIn.trim().toLowerCase() !== 'off') {
    const allowed = services(optIn);
    if (allowed.some(n => !['ollama','lmstudio'].includes(n))) throw new Error('TAPMYAI_MODEL_DOWNLOADS accepts ollama or lmstudio.');
    const enabled = allowed.filter(n => names.includes(n));
    if (enabled.length) result.TAPMYAI_MODEL_DOWNLOADS = enabled.join(',');
  }
  for (const name of names.filter(n => n !== 'strata')) {
    const prefix = 'TAPMYAI_' + name.toUpperCase();
    const key = prefix + '_PORT';
    const value = env[key] ?? old[key] ?? defaults[name];
    if (!/^\d{1,5}$/.test(value) || +value < 1 || +value > 65535 || taken.has(+value)) {
      throw new Error('Invalid or conflicting ' + key);
    }
    taken.add(+value);
    result[key] = String(+value);
    const folder = prefix + '_LIBRARY_DIR';
    const path = env[folder] ?? old[folder];
    if (path) {
      if (!isAbsolute(path) || resolve(path) === resolve(home) || dirname(resolve(path)) === resolve(path) ||
          !lstatSync(path).isDirectory()) throw new Error('Choose a dedicated ' + folder + '.');
      result[folder] = path;
    }
  }
  return result;
}

export function phoneKey(dir, name, create = false) {
  const file = join(dir, name + '.key');
  if (create && !existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex') + '\n', {flag:'wx',mode:0o600});
  if (!lstatSync(file).isFile()) throw new Error('Expected a private Bridge key file.');
  const key = readFileSync(file,'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('Invalid Bridge key for ' + name);
  return key;
}

export function localServices(config, dir, Fail, scheduler) {
  const local = new Map();
  for (const name of services(config.TAPMYAI_SERVICES)) {
    if (name === 'strata') continue;
    const prefix = 'TAPMYAI_' + name.toUpperCase();
    const port = Number(config[prefix + '_PORT']);
    const tasks = new ComputerTasks(join(dir,'task-results-' + name),port,Fail,'127.0.0.1',scheduler);
    const file = join(dir,name + '.upstream-key');
    const key = phoneKey(dir,name);
    const upstreamKey = () => {
      if (!existsSync(file)) return '';
      if (!lstatSync(file).isFile()) throw new Fail(503,'local-config','Check upstream key file.');
      const value = readFileSync(file,'utf8').trim();
      if (!value || /[\r\n]/.test(value) || value === key) throw new Fail(503,'local-config','Check upstream key file.');
      return value;
    };
    local.set(name, { name, port, tasks, key, upstreamKey, downloads:config.TAPMYAI_MODEL_DOWNLOADS?.split(',').includes(name) === true, folder:config[prefix + '_LIBRARY_DIR'] });
  }
  return local;
}

const common = new Set(['GET /v1/models','POST /v1/chat/completions','POST /v1/embeddings']);
const native = {
  ollama: new Set(['GET /api/tags','GET /api/ps','POST /api/generate']),
  lmstudio: new Set(['GET /api/v1/models','GET /api/v0/models','POST /api/v1/models/load','POST /api/v1/models/unload']),
  llamacpp: new Set(['GET /models','POST /models/load','POST /models/unload']),
  omlx: new Set(['GET /v1/models/status'])
};
function headers(key) {
  return { 'Content-Type':'application/json', ...(key ? { Authorization:'Bearer ' + key } : {}) };
}
function address(local,path) { return 'http://' + (local.host || '127.0.0.1') + ':' + local.port + path; }

export async function localStatus(local) {
  try {
    const response = await fetch(address(local,'/v1/models'), { headers:headers(local.upstreamKey()), redirect:'error', signal:AbortSignal.timeout(5000) });
    return response.ok && Array.isArray((await response.json()).data);
  } catch { return false; }
}

export async function forward(local, req, res, path, readBody, Fail) {
  const route = req.method + ' ' + path;
  const omlx = local.name === 'omlx' && req.method === 'POST' && /^\/v1\/models\/(?!\.{1,2}\/)[a-zA-Z0-9_.:+-]+\/(?:load|unload)$/.test(path);
  if (!omlx && !common.has(route) && !native[local.name]?.has(route)) throw new Fail(404,'not-found','Unsupported route.');
  const control = !common.has(route) && req.method === 'POST';
  const body = req.method === 'POST' ? await readBody(req) : undefined;
  if (req.method === 'POST' && (!body || typeof body !== 'object' || Array.isArray(body))) {
    throw new Fail(400,'bad-input','Expected a JSON object.');
  }
  if (control) {
    const id = omlx ? path.split('/')[3] : local.name === 'lmstudio' && path.endsWith('/unload') ? body.instance_id : body.model;
    if (typeof id !== 'string' || !id.trim() || id.length > 400) throw new Fail(400,'bad-model','Invalid model.');
    if (local.name === 'ollama') {
      if (!['5m','30m',-1,0].includes(body.keep_alive) || body.prompt !== '') throw new Fail(400,'bad-load','Load or unload only.');
      for (const key of Object.keys(body)) if (!['model','prompt','keep_alive','stream'].includes(key)) throw new Fail(400,'bad-load','Unsupported parameter.');
      body.stream = false;
    } else if ((omlx && Object.keys(body).length !== 0) ||
               (local.name === 'llamacpp' && Object.keys(body).some(k => k !== 'model'))) {
      throw new Fail(400,'bad-load','Unsupported parameter.');
    } else if (Object.keys(body).some(k => !['model','instance_id','context_length'].includes(k))) {
      throw new Fail(400,'bad-load','Unsupported parameter.');
    }
    if (local.tasks.scheduler.busy || local.tasks.scheduler.switching) throw new Fail(409,'busy','Model in use.');
    local.tasks.scheduler.switching = true;
  }
  try {
    await relay(req, res, address(local,path), body, {
      ...headers(local.upstreamKey()), Accept:body?.stream ? 'text/event-stream' : 'application/json'
    }, Fail, { name:local.name, streaming:!!body?.stream });
  } finally {
    if (control) local.tasks.scheduler.switching = false;
  }
}

// Both OpenAI-compatible endpoints and Strata agent streams are single-shot.
// A broken response must reset the downstream connection, never simulate EOF.
export async function relay(req, res, url, body, headers, Fail, {name, streaming, agentError}) {
  if (res.destroyed || res.writableEnded) return;
  const stop = new AbortController();
  const onClose = () => { if (!res.writableFinished) stop.abort(); };
  res.once('close',onClose);
  const deadline = streaming ? streamDeadline(stop) : null;
  const signal = AbortSignal.any([stop.signal,AbortSignal.timeout(24*3600000)]);
  try {
    const response = await fetch(url, {
      method:req.method, headers, body:JSON.stringify(body), redirect:'error', signal
    });
    signal.throwIfAborted();
    if (agentError && response.status !== 200) {
      let size = 0;
      const parts = [];
      for await (const chunk of response.body ?? []) {
        if ((size += chunk.length) > 65536) break;
        parts.push(chunk);
      }
      let json;
      try { json = JSON.parse(Buffer.concat(parts).toString()); } catch { /* generic refusal */ }
      return agentError(response.status,json);
    }
    res.writeHead(response.status, {
      'content-type':agentError ? 'application/x-ndjson; charset=utf-8' : response.headers.get('content-type') || 'application/json',
      'cache-control':'private, no-store, no-transform','x-content-type-options':'nosniff','x-accel-buffering':'no'
    });
    if (streaming) res.flushHeaders?.();
    if (!response.body) return res.end();
    const source = Readable.fromWeb(response.body);
    if (deadline) source.on('data',deadline.progress);
    await pipeline(source,res,{signal});
  } catch (e) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (signal.reason?.name === 'TimeoutError')
      throw new Fail(504,'stream-timeout','Stream timed out. Check the current turn before sending again.');
    if (agentError) throw new Fail(503,'strata-offline','Strata is not running on the computer.');
    throw new Fail(502,'local-offline','Cannot reach ' + name + ' on this computer.');
  } finally {
    deadline?.close();
    res.off('close',onClose);
    stop.abort();
  }
}
