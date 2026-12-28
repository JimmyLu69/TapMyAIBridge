// TapMyAI Bridge connects the iOS app to local model servers over Tailscale.
// Keep the original stratachat wire keys and history names for existing desktop sessions.
// Strata uses its own key. Other providers use separate Bridge credentials.
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import os from 'node:os';
import { isIPv4 } from 'node:net';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { open, readdir, realpath, lstat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { ComputerQueue, ComputerTasks, machine } from './tasks.mjs';
import { services, settingsForLocal, localServices, localStatus, forward } from './local.mjs';
import { redeemPairing } from './pairing.mjs';
const VERSION = '2.0.3';
const DIR = dirname(fileURLToPath(import.meta.url));
process.umask(0o077);
const CONFIG = join(DIR, 'bridge-config.json');
const config = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : {};
{
  for (const name of ['STRATA_BRIDGE_HOST','STRATA_BRIDGE_PORT','STRATA_API_HOST','STRATA_API_PORT',
                      'STRATA_HOME','STRATA_PORT','STRATA_LIBRARY_DIR','STRATA_LIBRARY_RECURSIVE']) {
    if (typeof config[name] === 'string') process.env[name] ??= config[name];
  }
}
function port(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('Invalid ' + name);
  return value;
}
const HOST = process.env.STRATA_BRIDGE_HOST;
const PORT = port('STRATA_BRIDGE_PORT', 47835);
const STRATA = { host: '127.0.0.1', port: port('STRATA_PORT', 47831) };
const DATA = join(process.env.STRATA_HOME || join(os.homedir(), '.strata'), 'data');
const STATE_FILE = join(DATA, 'state.json');
const LOG = join(DIR, 'bridge.log');
const BACKUPS = join(DIR, 'chat-backups');
const MAX_BODY = 48 * 1024 * 1024;
const IMAGES = join(DIR, 'chat-images');          // copies of pictures sent in Strata's window
const OLD_IMAGES = join(BACKUPS, 'images');       // pictures of deleted chats, kept 30 days
const KEEP_BACKUPS = 40;
const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MSG_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const IMAGE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const RESERVED = new Set(['index', 'import', 'conflicts']);

if (HOST !== '127.0.0.1' && (!HOST || !isIPv4(HOST) || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(HOST))) {
  console.error('Run the installer or set STRATA_BRIDGE_HOST to your Tailscale IPv4.'); process.exit(1);
}

function log(text) {
  try {
    try { if (statSync(LOG).size > 2 * 1024 * 1024) renameSync(LOG, LOG + '.old'); } catch { /* no log yet */ }
    appendFileSync(LOG, new Date().toISOString() + ' ' + text + '\n');
  } catch { /* logging never stops the bridge */ }
}

class Fail extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
// The authenticated upstream must be on this computer, never a URL from the client.
const apiHost = process.env.STRATA_API_HOST || '127.0.0.1';
if (apiHost !== '127.0.0.1' && (apiHost !== HOST || !isIPv4(apiHost))) {
  throw new Error('STRATA_API_HOST must be 127.0.0.1 or the local Bridge IPv4 address.');
}
const settings = settingsForLocal(process.env, config, {STRATA_BRIDGE_PORT:PORT, STRATA_PORT:STRATA.port, STRATA_API_PORT:port('STRATA_API_PORT',47832)}, os.homedir());
const scheduler = new ComputerQueue();
const local = localServices(settings,DIR,Fail,scheduler);
const strataEnabled = services(settings.TAPMYAI_SERVICES).includes('strata');
const strataTasks = new ComputerTasks(join(DIR, 'task-results'), port('STRATA_API_PORT', 47832), Fail, apiHost, scheduler);

// ---- API key ---------------------------------------------------------------
// null: no key set. Throws when the file cannot be read (it may be mid-write): the caller answers 503, never "open".
function strataKey() {
  const key = JSON.parse(readFileSync(STATE_FILE, 'utf8'))?.serving?.apiKey;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}
const digest = text => createHash('sha256').update(String(text)).digest();
const same = (given, key) => timingSafeEqual(digest(typeof given === 'string' ? given : ''), digest(key));
async function requireKey(req, provider) {
  let key = provider?.key;
  if (!provider) for (let i = 0; ; i++) {
    try { key = strataKey(); break; }
    catch { if (i >= 3) throw new Fail(503, 'key-unreadable', 'Strata settings could not be read.'); await new Promise(r => setTimeout(r, 60)); }
  }
  if (!key) throw new Fail(503, 'no-key', 'Strata has no API key. Create one in Strata first.');
  const h = req.headers.authorization;
  const bearer = typeof h === 'string' && /^Bearer /i.test(h) ? h.slice(7).trim() : '';
  const a = same(bearer, key), b = same(req.headers['x-api-key'], key);
  if (!(a || b)) throw new Fail(401, provider ? 'bad-local-key' : 'bad-key', 'Invalid API key');
  return provider ? undefined : key;
}

// Bind chat sync to this installation and Strata data directory. Never expose its path.
function installationID() {
  const path = join(DIR, '.sync-id');
  if (!existsSync(path)) {
    try { writeFileSync(path, randomUUID(), {flag:'wx', mode:0o600}); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const id = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Invalid .sync-id. Restore the original file.');
  return createHash('sha256').update(id).update('\0').update(DATA).digest('hex');
}
const instanceID = strataEnabled ? installationID() : null;

// ---- Strata's local API ----------------------------------------------------
function strata(method, path, { body, headers = {}, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = http.request({ ...STRATA, method, path, headers: { host: STRATA.host + ':' + STRATA.port, 'x-strata-client': 'stratachat-bridge', 'x-strata-window': 'stratachat-bridge', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, res => {
      const parts = [];
      res.on('data', c => parts.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        if (res.statusCode >= 200 && res.statusCode < 300 && json !== null) return resolve(json);
        const status = [400, 403, 404, 409, 507].includes(res.statusCode) ? res.statusCode : 502;
        reject(new Fail(status, json?.code || (status === 409 ? 'busy' : 'strata-error'), String(json?.error || 'Strata refused the request.').slice(0, 400)));
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Fail(504, 'strata-timeout', 'Strata did not answer in time.')));
    req.on('error', e => reject(e instanceof Fail ? e : new Fail(503, 'strata-offline', 'Strata is not running on the computer.')));
    if (data) req.write(data);
    req.end();
  });
}

// ---- models ----------------------------------------------------------------
const jobView = j => j && { id: j.id, kind: j.kind, state: j.state, model: j.model ?? null, summary: typeof j.summary === 'string' ? j.summary.slice(0, 400) : '', error: typeof j.error === 'string' ? j.error.slice(0, 400) : null, startedAt: j.startedAt ?? null, finishedAt: j.finishedAt ?? null };
function modelsView(n) {
  const instances = (n.instances ?? []).map(i => ({ instanceId: i.id, modelId: i.model, apiModelId: i.apiModelId ?? i.model, label: i.label ?? i.model, status: i.status, phase: i.phase ?? null, context: i.context ?? null, vision: i.vision === true, loadedAt: i.loadedAt ?? null, isDefault: i.id === n.defaultId, error: typeof i.error === 'string' ? i.error.slice(0, 400) : null }));
  const names = new Map((n.catalog?.families ?? []).flatMap(f => (f.sizes ?? []).map(s => [s.id, s.label ?? s.name])).filter(x => x[0] && x[1]));
  const available = (n.installed?.models ?? []).map(m => ({ modelId: m.model, label: instances.find(i => i.modelId === m.model)?.label ?? names.get(m.model) ?? m.model_name ?? m.model, ready: m.ready === true, loaded: instances.some(i => i.modelId === m.model && i.status === 'ready'), diskGb: m.diskGb ?? null, context: m.context ?? null, images: m.images === true || m.images === 'yes' }));
  const jobs = n.jobs ?? [];
  const running = jobs.find(j => j.state === 'running') ?? null;
  const last = [...jobs].reverse().find(j => j.kind === 'load' && j.state !== 'running') ?? null;
  return { available: n.available === true, checking: n.checking === true, error: typeof n.error === 'string' ? n.error.slice(0, 400) : null, instances, models: available, job: jobView(running), lastLoad: jobView(last) };
}
const native = () => strata('GET', '/api/native');

// The native start call returns while the model is still loading. Keep the
// desktop queue reserved until that operation ends, even if the phone leaves.
async function monitorLoad(id) {
  let failures = 0;
  try {
    for (;;) {
      await wait(1000, undefined, {ref:false});
      try {
        const state = await strata('GET', '/api/native', {timeout:5000});
        const job = state.jobs?.find(item => item.id === id);
        if (job?.state !== 'running' && job?.state !== 'queued') return;
        failures = 0;
      } catch {
        // A closed desktop service cannot keep other engines blocked forever.
        if (++failures >= 3) return;
      }
    }
  } finally { scheduler.switching = false; }
}

async function loadModel(body) {
  const id = typeof body?.modelId === 'string' ? body.modelId : '';
  if (!id || id.length > 200) throw new Fail(400, 'bad-model', 'modelId is required.');
  const n = await native();
  const entry = (n.installed?.models ?? []).find(m => m.model === id);
  if (!entry) throw new Fail(404, 'unknown-model', 'This model is not installed on the computer.');
  if (entry.ready !== true) throw new Fail(409, 'model-not-ready', 'This model is not fully installed.');
  if ((n.instances ?? []).some(i => i.model === id && i.status === 'ready')) return { alreadyLoaded: true, ...modelsView12(n) };
  if ((n.jobs ?? []).some(j => j.state === 'running')) throw new Fail(409, 'operation-running', 'Another model operation is running.');
  // The same request the Models page sends; the picture-reading choice is left out so the one saved for the model is used.
  const args = { model: id, multiple: false, ...(typeof entry.resourceProfile === 'string' && entry.resourceProfile ? { resourceProfile: entry.resourceProfile } : {}) };
  const job = await strata('POST', '/api/native/operations', { body: { kind: 'load', args } });
  log('load requested: ' + id);
  return { ...modelsView12(await native()), started: jobView(job) };
}
async function unloadModel(body) {
  const id = typeof body?.instanceId === 'string' ? body.instanceId : '';
  if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Fail(400, 'bad-instance', 'instanceId is required.');
  const n = await native();
  if (!(n.instances ?? []).some(i => i.id === id)) throw new Fail(404, 'not-loaded', 'This model is no longer loaded.');
  if ((n.jobs ?? []).some(j => j.state === 'running')) throw new Fail(409, 'operation-running', 'Another model operation is running.');
  await strata('POST', '/api/native/instances/' + id + '/unload', { body: {}, timeout: 120000 });
  log('unloaded instance ' + id);
  return modelsView12(await native());
}
async function cancelLoad(id) {
  const n = await native();
  const job = (n.jobs ?? []).find(j => j.id === id);
  if (!job) throw new Fail(404, 'no-operation', 'No such operation.');
  if (job.kind !== 'load') throw new Fail(403, 'not-a-load', 'Only a model load can be cancelled from here.');
  if (job.state !== 'running') throw new Fail(409, 'not-running', 'This operation is no longer running.');
  await strata('POST', '/api/native/operations/' + id + '/cancel', { body: {} });
  log('cancelled load ' + id);
  return modelsView12(await native());
}

// ---- pictures --------------------------------------------------------------
const str = v => (typeof v === 'string' ? v : '');
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const UPLOAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PHONE_FILE = /^phone-([A-Za-z0-9][A-Za-z0-9_-]{0,127})-([0-9a-f]{16})\.(jpg|png|webp)$/;
// A phone picture is a file in Strata's default folder, shown by Strata's window as a Markdown picture at the end of the message.
const PHONE_IMAGE = /(?:^|\n\n)!\[手机图片\]\(\/api\/files\/raw\?sessionId=stratachat&path=\.strata%2Fattachments%2F(phone-[A-Za-z0-9_-]+\.(?:jpg|png|webp))\)$/;
const imageType = b => (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png' : b.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ? 'image/jpeg' : b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null);
const uploadName = name => String(name ?? 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 120) || 'file'; // as Strata names uploads
async function workspaceList() { return (await strata('GET', '/api/workspaces')).workspaces ?? []; }
async function attachmentsDir() {
  const root = (await workspaceList())[0]?.path;
  if (!root) throw new Fail(503, 'no-folder', 'Strata has no default folder.');
  return join(root, '.strata', 'attachments');
}
async function savePhoneImage(chatId, dataUrl) {
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'), type = imageType(bytes);
  if (!type) throw new Fail(400, 'bad-image', 'A picture is not valid.');
  const dir = await attachmentsDir(), name = 'phone-' + chatId + '-' + createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '.' + EXT[type];
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, name))) { writeFileSync(join(dir, name + '.part'), bytes); renameSync(join(dir, name + '.part'), join(dir, name)); }
  return name;
}
const indexOf = chatId => { try { const v = JSON.parse(readFileSync(join(IMAGES, chatId, 'index.json'), 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; } };
// Strata's window sends each picture to the host, which keeps it for a day. Keep a copy, so that the phone can show it later.
const seenUploads = new Set();
function keepUploads() {
  const dir = join(DATA, 'uploads');
  let names; try { names = readdirSync(dir); } catch { return; }
  for (const f of names) {
    const id = f.slice(0, -5);
    if (!f.endsWith('.json') || seenUploads.has(id) || !UPLOAD.test(id)) continue;
    try {
      const m = JSON.parse(readFileSync(join(dir, f), 'utf8')), ext = EXT[m.type];
      if (m.kind === 'image' && ext && CHAT_ID.test(str(m.chatId))) {
        const list = indexOf(m.chatId), to = join(IMAGES, m.chatId);
        if (!list.some(x => x.id === id)) {
          mkdirSync(to, { recursive: true });
          copyFileSync(join(dir, id + '.' + ext), join(to, id + '.' + ext));
          list.push({ id, ext, name: str(m.name), at: Math.round(statSync(join(dir, f)).mtimeMs) });
          writeFileSync(join(to, 'index.json.part'), JSON.stringify(list)); renameSync(join(to, 'index.json.part'), join(to, 'index.json'));
          log('kept a picture for ' + m.chatId);
        }
      }
      seenUploads.add(id);
    } catch { /* still being written: next time */ }
  }
}
// message id -> [{ id | null, name }]: a photo is the first unused copy with its name that was sent with (or after) its message.
function desktopPictures(session) {
  const out = new Map(), withPhotos = (Array.isArray(session.messages) ? session.messages : []).filter(m => Array.isArray(m?.photos) && m.photos.length);
  if (!withPhotos.length || !CHAT_ID.test(str(session.id))) return out;
  const free = indexOf(session.id).sort((a, b) => a.at - b.at);
  for (const m of withPhotos) out.set(m.id, m.photos.slice(0, 8).map(p => {
    const at = free.findIndex(x => x.name === uploadName(p?.name) && x.at >= Date.parse(m.at) - 5000);
    const hit = at < 0 ? null : free.splice(at, 1)[0];
    return { id: hit ? hit.id + '.' + hit.ext : null, name: str(p?.name) || '图片' };
  }));
  return out;
}
async function pictureFile(chatId, name) {
  const phone = PHONE_FILE.exec(name), copy = /^([0-9a-f-]{36})\.(jpg|png|webp)$/.exec(name);
  let dir;
  if (phone && phone[1] === chatId) dir = await attachmentsDir();
  else if (copy && UPLOAD.test(copy[1])) dir = join(IMAGES, chatId);
  else throw new Fail(404, 'no-image', 'No such picture.');
  try {
    const real = realpathSync(join(dir, name));
    if (relative(realpathSync(dir), real) !== name) throw new Error('outside');
    return { bytes: readFileSync(real), type: MIME[name.split('.').pop()] };
  } catch { throw new Fail(404, 'no-image', 'No such picture.'); }
}
function putAway(file) {
  try {
    if (!lstatSync(file).isFile()) return;
    mkdirSync(OLD_IMAGES, { recursive: true });
    copyFileSync(file, join(OLD_IMAGES, basename(file)));
    unlinkSync(file);
  } catch { /* leave the original in place for a later cleanup */ }
}
async function dropPictures(chatId) {
  const folder = join(IMAGES,chatId);
  if (existsSync(folder) && lstatSync(folder).isDirectory()) {
    for (const x of indexOf(chatId)) {
      if (UPLOAD.test(str(x?.id)) && Object.hasOwn(MIME,str(x?.ext))) putAway(join(folder,x.id + '.' + x.ext));
    }
    // If copying a file failed or this directory contains anything unexpected,
    // preserve it, including its index, instead of recursively removing it.
    if (readdirSync(folder).every(name => name === 'index.json')) {
      if (existsSync(join(folder,'index.json'))) unlinkSync(join(folder,'index.json'));
      rmdirSync(folder);
    }
  }
  const dir = await attachmentsDir();
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (PHONE_FILE.exec(f)?.[1] === chatId) putAway(join(dir, f));
  try { unlinkSync(join(dir, historyName(chatId))); } catch { /* none */ }
}
// Chats deleted in Strata's window leave their pictures behind.
async function tidyPictures() {
  const {ids:alive,unreadable} = await chatDirectory();
  if (!alive.size || unreadable.size) return;
  const dir = await attachmentsDir(), gone = new Set();
  const old = file => { try { return Date.now() - statSync(file).mtimeMs > 3600_000; } catch { return false; } };
  if (existsSync(IMAGES)) for (const id of readdirSync(IMAGES)) if (CHAT_ID.test(id) && !alive.has(id) && old(join(IMAGES, id, 'index.json'))) gone.add(id);
  if (existsSync(dir)) for (const f of readdirSync(dir)) { const id = PHONE_FILE.exec(f)?.[1]; if (id && !alive.has(id) && old(join(dir, f))) gone.add(id); }
  for (const id of gone) await serial(id, async () => {
    try { await readSyncedChat(id); }
    catch (error) {
      if (error.status === 404 && error.code === 'no-chat') await dropPictures(id);
    }
  });
  if (existsSync(OLD_IMAGES)) for (const f of readdirSync(OLD_IMAGES)) { const p = join(OLD_IMAGES, f); if (Date.now() - statSync(p).mtimeMs > 30 * 86400_000) unlinkSync(p); }
}

// ---- folders ("workspaces" in Strata) ----------------------------------------
const FOLDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const folderOf = (list, workspace) => (workspace ? list.findIndex(w => w.path === workspace || w.aliases?.includes(workspace)) : -1);
// The first workspace is Strata's default and cannot be removed: the phone shows its chats as not in a folder.
const folderView = list => list.slice(1).map(w => ({ id: w.id, name: w.name }));
const folderIdOf = (list, workspace) => { const i = folderOf(list, workspace); return i > 0 ? list[i].id : null; };
const byName = (list, name, except) => list.slice(1).some(w => w.id !== except && String(w.name).toLowerCase() === name.toLowerCase());
function folderName(value) {
  const name = str(value).replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 60);
  if (!name) throw new Fail(400, 'bad-folder-name', 'Type a name for the folder.');
  return name;
}
async function createFolder(body) {
  const name = folderName(body?.name), list = await workspaceList();
  if (byName(list, name)) throw new Fail(409, 'folder-exists', 'There is already a folder with this name.');
  let dir = name.replace(/[\\/:*?"<>|]/g, '_').replace(/[. ]+$/, '').replace(/^\.+/, '') || '文件夹';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(dir)) dir = '_' + dir;
  const parent = join(dirname(list[0].path), 'Folders'), used = new Set(list.map(w => String(w.path).toLowerCase()));
  let path = join(parent, dir);
  for (let n = 2; used.has(path.toLowerCase()) || (existsSync(path) && !statSync(path).isDirectory()); n++) path = join(parent, dir + ' ' + n);
  mkdirSync(path, { recursive: true });
  const ws = await strata('POST', '/api/workspaces', { body: { path } });
  if (ws.name !== name) await strata('PATCH', '/api/workspaces/' + ws.id, { body: { name } });
  log('created folder ' + ws.id);
  return { folders: folderView(await workspaceList()), id: ws.id };
}
async function knownFolder(id) {
  const list = await workspaceList(), at = list.findIndex(w => w.id === id);
  if (at < 1) throw new Fail(404, 'no-folder', 'This folder is no longer on the computer.');
  return { list, folder: list[at] };
}
async function renameFolder(id, body) {
  const name = folderName(body?.name), { list } = await knownFolder(id);
  if (byName(list, name, id)) throw new Fail(409, 'folder-exists', 'There is already a folder with this name.');
  await strata('PATCH', '/api/workspaces/' + id, { body: { name } });
  log('renamed folder ' + id);
  return { folders: folderView(await workspaceList()), id };
}
/** Takes the folder off Strata's list, as Strata does. Its chats go back to the default list; files on the disk stay. */
async function deleteFolder(id) {
  const { list, folder } = await knownFolder(id), inside = [];
  const snapshot = await listChats();
  if (snapshot.unreadable.length) throw unverifiedChat();
  for (const c of snapshot.chats) if (c.folderId === id) inside.push(c.id);
  for (const c of inside) { const e = await readChatOrNull(c); if (e) await refuseBusyChat(c, e.session); }
  for (const c of inside) await moveChat(c, null);
  const check = await listChats();
  if (check.unreadable.length || check.chats.some(c => c.folderId === id)) throw unverifiedChat();
  await strata('DELETE', '/api/workspaces/' + id);
  try { if (dirname(folder.path) === join(dirname(list[0].path), 'Folders') && !readdirSync(folder.path).length) rmdirSync(folder.path); } catch { /* an empty folder may stay */ }
  log('removed folder ' + id + ', moved ' + inside.length + ' chats out');
  return { folders: folderView(await workspaceList()), id };
}
function moveChat(id, folderId) {
  return serial(id, async () => {
    const list = await workspaceList(), target = folderId === null ? list[0] : list.slice(1).find(w => w.id === folderId);
    if (!target) throw new Fail(404, 'no-folder', 'This folder is no longer on the computer.');
    for (let attempt = 0; ; attempt++) {
      const envelope = await readChatOrNull(id);
      if (!envelope) throw new Fail(404, 'not-found', 'No such chat.');
      await refuseBusyChat(id, envelope.session);
      if (envelope.session.workspace === target.path) return { id, rev: envelope.rev, folderId };
      const check = await readChatOrNull(id);
      if (check?.rev !== envelope.rev) { if (attempt < 4) continue; throw new Fail(409, 'chat-busy', 'This chat is changing on the computer.'); }
      const saved = await strata('PUT', chatPath(id), { body: JSON.stringify({ ...envelope.session, workspace: target.path }), headers: { 'x-strata-base-rev': String(envelope.rev) }, timeout: 60000 });
      confirmWrite(id, saved, envelope.rev);
      log('moved chat ' + id + ' rev ' + saved.rev);
      return { id, rev: saved.rev, folderId };
    }
  });
}

// ---- the assistant's memory ---------------------------------------------------
// Strata's assistant remembers a chat in a session of its own and never looks at messages added from outside. Letting go of that session makes
// its next answer start from the visible chat: Strata hands it the last 12 messages (1500 characters each). A longer chat also gets its text as a file.
const historyName = id => 'stratachat-history-' + id + '.md';
async function refreshAssistant(id, session) {
  try {
    const old = JSON.parse(readFileSync(join(DATA, 'agent', 'sessions.json'), 'utf8'))?.[id];
    if (old) appendFileSync(join(BACKUPS, 'assistant-sessions.jsonl'), JSON.stringify({ at: new Date().toISOString(), chatId: id, session: old }) + '\n');
  } catch { /* no session yet */ }
  await strata('POST', '/api/agent/chat/forget', { body: { chatId: id } });
  const rows = session.messages.filter(m => (m.role === 'user' || m.role === 'assistant') && str(m.content).trim() && !m.local);
  if (rows.length <= 12 && rows.every(m => m.content.length <= 1500)) return;
  let text = '', from = rows.length;
  while (from > 0 && text.length < 60000) { from--; text = '## ' + (rows[from].role === 'user' ? 'User' : 'Assistant') + '\n\n' + rows[from].content.slice(0, 12000) + '\n\n' + text; }
  const dir = await attachmentsDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, historyName(id));
  writeFileSync(file, '# Earlier messages of this chat (including those written on the phone)\n\n' + text);
  await strata('POST', '/api/chat/attachments', { body: { sessionId: id, path: file } });
}

// ---- chats -----------------------------------------------------------------
function chatView(envelope) {
  const s = envelope.session ?? {}, pictures = desktopPictures(s);
  const messages = (Array.isArray(s.messages) ? s.messages : []).filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.id === 'string').map(m => {
    const extra = m.stratachat && typeof m.stratachat === 'object' ? m.stratachat : null;
    const own = PHONE_IMAGE.exec(str(m.content)), seen = pictures.get(m.id) ?? [];
    return {
      id: m.id, role: m.role, content: own ? str(m.content).slice(0, own.index) : extra?.imageOnly === true ? '' : str(m.content),
      reasoning: str(m.reasoning),
      at: str(m.at) || str(s.updatedAt), error: typeof m.error === 'string' ? m.error : null, streaming: m.streaming === true,
      images: [...(own ? [{ id: own[1], name: '手机图片' }] : []), ...seen.filter(p => p.id)],
      photos: seen.filter(p => !p.id).map(p => p.name), // pictures that only Strata's window still has
      image: typeof extra?.image === 'string' && IMAGE.test(extra.image) ? extra.image : null,
      model: typeof m.model === 'string' ? m.model : null,
    };
  });
  return { id: s.id, rev: Number(envelope.rev) || 0, title: str(s.title), preferences: prefsOf(s), defaultTitle: s.defaultTitle === true, createdAt: str(s.createdAt), updatedAt: str(s.updatedAt), fromPhone: s.stratachat?.origin === 'phone', messages };
}
const chatPath = id => '/api/chats/' + encodeURIComponent(id);
const unverifiedChat = () => new Fail(502,'chat-unverified','Could not verify the chat. Check Strata and sync again.');
async function readChat(id) {
  const row = await strata('GET', chatPath(id), { timeout: 60000 });
  if (row?.session?.id !== id || !Array.isArray(row.session.messages) ||
      !Number.isSafeInteger(row.rev) || row.rev < 0) throw unverifiedChat();
  const seen = new Set();
  for (const message of row.session.messages) {
    if (!message || typeof message !== 'object') throw unverifiedChat();
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    if (typeof message.id !== 'string' || !message.id || seen.has(message.id) ||
        (message.content != null && typeof message.content !== 'string')) throw unverifiedChat();
    seen.add(message.id);
  }
  return row;
}
async function readChatOrNull(id) { try { return await readChat(id); } catch (e) { if (e.status === 404) return null; throw e; } }

async function chatDirectory() {
  const list = await strata('GET', '/api/chats');
  const invalid = () => new Fail(502, 'bad-chat-list', 'Strata returned an incomplete chat list.');
  const validID = id => typeof id === 'string' && CHAT_ID.test(id);
  if (!Array.isArray(list?.chats)) throw invalid();
  const ids = new Set(), unreadable = new Set();
  for (const batch of [list.damaged ?? [], list.newer ?? []]) {
    if (!Array.isArray(batch)) throw invalid();
    for (const id of batch) {
      if (!validID(id)) throw invalid();
      unreadable.add(id);
    }
  }
  for (const chat of list.chats) {
    if (!validID(chat?.id) || ids.has(chat.id) || !Number.isSafeInteger(chat.rev) || chat.rev < 0) throw invalid();
    ids.add(chat.id);
  }
  return {chats:list.chats,ids,unreadable};
}

// A 404 on a direct lookup can cause the phone to move its copy to Trash.
// Verify that Strata really omitted this chat and that individual chat
// lookups still work before reporting a deletion to any client.
async function readSyncedChat(id) {
  const found = await readChatOrNull(id);
  if (found) return chatView(found);
  let list;
  try { list = await chatDirectory(); } catch { throw unverifiedChat(); }
  if (list.ids.has(id) || list.unreadable.has(id)) throw unverifiedChat();
  const peer = list.chats.find(chat => !list.unreadable.has(chat.id));
  if (!peer) throw unverifiedChat();
  let other;
  try { other = await readChat(peer.id); } catch { throw unverifiedChat(); }
  if (other.rev !== peer.rev) throw unverifiedChat();
  throw new Fail(404,'no-chat','No such chat.');
}

const counts = new Map(); // id -> { rev, count, workspace }
function confirmWrite(id, saved, previous = -1) {
  // An ambiguous reply can still mean the write reached disk. Invalidate the
  // cache but never let the phone mark its local edits as synced on that basis.
  counts.delete(id);
  if (!Number.isSafeInteger(saved?.rev) || saved.rev <= previous || saved.conflict ||
      (saved.id != null && saved.id !== id)) throw unverifiedChat();
}
async function listChats() {
  const [l, list] = await Promise.all([chatDirectory(), workspaceList()]);
  const chats = [], unreadable = l.unreadable;
  for (const c of l.chats) {
    if (unreadable.has(c.id)) continue;
    let known = counts.get(c.id);
    if (!known || known.rev !== c.rev) {
      let e;
      try { e = await readChatOrNull(c.id); }
      catch (error) { if (error.code !== 'chat-unverified') throw error; }
      if (!e || e.rev !== c.rev) { unreadable.add(c.id); continue; }
      known = { rev: c.rev, count: e.session.messages.length, workspace: str(e.session.workspace), preferences: prefsOf(e.session) };
      counts.set(c.id, known);
    }
    chats.push({ id: c.id, rev: c.rev, title: c.title, createdAt: c.createdAt, updatedAt: c.updatedAt, messageCount: known.count, folderId: folderIdOf(list, known.workspace), ...(known.preferences ? { preferences: known.preferences } : {}) });
  }
  // Chats Strata can see but not read. The phone must not take these for deleted ones.
  return { computer: os.hostname(), instanceID, revisionDeletes:true, maxThinkingBudget, folders: folderView(list), chats, unreadable: [...unreadable] };
}
async function refuseBusyChat(id, session) {
  const a = await strata('GET', '/api/chat/active');
  const live = [...(a.turns ?? []), ...(a.woken ?? [])].some(t => (t?.chatId ?? t?.id ?? t) === id);
  // A page also streams without an agent turn: the reply is marked in the chat. A mark older than 10 minutes was left by a crash.
  const marked = (session?.messages ?? []).some(m => m?.streaming === true && Date.now() - Date.parse(session.updatedAt || m.at || 0) < 600000);
  if (live || marked) throw new Fail(409, 'chat-busy', 'This chat is answering on the computer.');
}
function backup(envelope) {
  mkdirSync(BACKUPS, { recursive: true });
  const name = new Date().toISOString().replace(/[:.]/g, '-') + '_' + envelope.session.id + '.json';
  writeFileSync(join(BACKUPS, name), JSON.stringify(envelope));
  const all = readdirSync(BACKUPS).filter(n => n.endsWith('.json')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) try { unlinkSync(join(BACKUPS, old)); } catch { /* left */ }
}
function isoOr(value, fallback) { const t = Date.parse(value); return Number.isFinite(t) ? new Date(Math.min(t, Date.now())).toISOString() : fallback; }
function incoming(m) {
  if (!m || typeof m !== 'object' || !MSG_ID.test(str(m.id)) || !['user', 'assistant'].includes(m.role)) throw new Fail(400, 'bad-message', 'A message is not valid.');
  if (typeof m.content !== 'string' || (m.reasoning != null && typeof m.reasoning !== 'string')) throw new Fail(400, 'bad-message', 'A message is not valid.');
  const image = typeof m.image === 'string' ? m.image : null;
  if (image && (image.length > 9 * 1024 * 1024 || !IMAGE.test(image))) throw new Fail(400, 'bad-image', 'A picture is not valid.');
  return {
    id: m.id, role: m.role, content: m.content, at: isoOr(m.at, new Date().toISOString()),
    ...(m.role === 'assistant' ? { streaming: false } : {}), ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    ...(typeof m.error === 'string' && m.error ? { error: m.error.slice(0, 500) } : {}), ...(typeof m.model === 'string' && m.model ? { model: m.model.slice(0, 200) } : {}),
    stratachat: { origin: 'phone' }, ...(image ? { newImage: image } : {}),
  };
}
// New phone messages go in as one block, after the last computer message that is not newer than the block's first one.
function mergeMessages(current, added, removed) {
  const gone = new Set(removed), have = new Set(current.map(m => m?.id));
  const kept = current.filter(m => !gone.has(m?.id));
  const fresh = added.filter(m => !have.has(m.id) && !gone.has(m.id));
  if (!fresh.length) return kept;
  let at = kept.length;
  while (at > 0 && Date.parse(kept[at - 1]?.at) > Date.parse(fresh[0].at)) at--;
  // never between a question and its answer
  while (at < kept.length && kept[at]?.role === 'assistant') at++;
  return [...kept.slice(0, at), ...fresh, ...kept.slice(at)];
}
const chains = new Map(); // one write at a time per chat
function serial(id, work) {
  const run = (chains.get(id) ?? Promise.resolve()).then(work, work);
  const tail = run.catch(() => {}).then(() => { if (chains.get(id) === tail) chains.delete(id); });
  chains.set(id, tail);
  return run;
}
async function storePictures(id, messages) {
  for (const m of messages) if (m.newImage) {
    const name = await savePhoneImage(id, m.newImage);
    delete m.newImage;
    m.content = (m.content.trim() ? m.content + '\n\n' : '') + '![手机图片](/api/files/raw?sessionId=stratachat&path=.strata%2Fattachments%2F' + name + ')';
    m.markdown = true;
  }
}
/** body: { create?, title?, createdAt?, updatedAt?, messages?: new ones only, removedIds? }. Computer messages are never rewritten. */
function writeChat(id, body, { mustCreate = false } = {}) {
  return serial(id, async () => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Fail(400, 'bad-chat', 'The chat is not valid.');
    const added = (Array.isArray(body.messages) ? body.messages : []).map(incoming);
    const removed = (Array.isArray(body.removedIds) ? body.removedIds : []).filter(x => typeof x === 'string' && MSG_ID.test(x));
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : null;
    const prefs = body.preferences === undefined ? null : cleanPreferences(body.preferences);
    const agentTurn = body.agentTurn === true;
    for (let attempt = 0; ; attempt++) {
      const envelope = await readChatOrNull(id), now = new Date().toISOString();
      if (!envelope && !(mustCreate || body.create === true)) throw new Fail(404, 'not-found', 'No such chat.');
      if (!envelope) {
        // A lookup failure must never turn an existing chat into an empty
        // writable session, even when the phone is retrying a creation.
        const list = await chatDirectory();
        if (list.ids.has(id) || list.unreadable.has(id)) throw unverifiedChat();
      }
      // Changing only the mode or thinking level does not touch the messages, so it may happen while the chat answers.
      const prefsOnly = !!prefs && !added.length && !removed.length && !title;
      if (envelope && !prefsOnly) await refuseBusyChat(id, envelope.session);
      const old = envelope?.session;
      if (!attempt) await storePictures(id, added);
      const list = old ? null : await workspaceList(), wanted = list?.slice(1).find(w => w.id === body.folderId) ?? list?.[0];
      const base = old ?? { id, title: title ?? '手机对话', defaultTitle: false, createdAt: isoOr(body.createdAt, now), updatedAt: now, messages: [], workspace: wanted?.path ?? '', tokensIn: 0, tokensOut: 0, preferences: { mode: 'manual', thinking: 'Medium', thinkingBudget: 0, ...(prefs ?? {}) }, statsAvailable: false, stratachat: { origin: 'phone' } };
      const oldMessages = Array.isArray(base.messages) ? base.messages : [];
      const messages = mergeMessages(oldMessages, added, removed);
      const changed = !old || messages.length !== oldMessages.length || messages.some((m, i) => m !== oldMessages[i]);
      const renamed = !!title && title !== base.title;
      const oldPrefs = base.preferences && typeof base.preferences === 'object' ? base.preferences : {};
      const prefsChanged = !!old && !!prefs && Object.keys(prefs).some(k => oldPrefs[k] !== prefs[k]);
      if (!changed && !renamed && !prefsChanged) return { ...chatView(envelope), written: false };
      if (old && oldMessages.some(m => !messages.includes(m))) backup(envelope);
      const stamp = isoOr(body.updatedAt, now);
      const session = { ...base, ...(prefsChanged ? { preferences: { ...oldPrefs, ...prefs } } : {}), ...(renamed ? { title, defaultTitle: false } : {}), messages, ...(changed ? { updatedAt: old && str(old.updatedAt) > stamp ? old.updatedAt : stamp } : {}) };
      // Strata itself does not refuse a stale save, so look once more right before writing.
      const check = await readChatOrNull(id);
      if (check?.rev !== envelope?.rev) { if (attempt < 4) continue; throw new Fail(409, 'chat-busy', 'This chat is changing on the computer.'); }
      const saved = await strata('PUT', chatPath(id), { body: JSON.stringify(session), headers: envelope ? { 'x-strata-base-rev': String(envelope.rev) } : {}, timeout: 60000 });
      confirmWrite(id, saved, envelope?.rev);
      if (changed && !agentTurn) await refreshAssistant(id, session).catch(e => log('assistant memory of ' + id + ' not refreshed: ' + String(e?.message).slice(0, 120)));
      log((old ? 'updated chat ' : 'created chat ') + id + ' rev ' + saved.rev);
      return { ...chatView({ rev: saved.rev, session }), written: true };
    }
  });
}
function deleteChat(id, req) {
  const raw = req.headers['x-tapmyai-chat-revision'];
  if (req.headers['x-tapmyai-instance'] !== instanceID || typeof raw !== 'string' ||
      !/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Fail(428,'revision-required','Update the app and review this chat before deleting.');
  }
  const check = envelope => {
    if (envelope?.rev !== Number(raw) || envelope?.session?.id !== id) {
      throw new Fail(409,'chat-changed','Chat changed. Review the new version before deleting.');
    }
  };
  return serial(id, async () => {
    const envelope = await readChatOrNull(id);
    check(envelope);
    await refuseBusyChat(id, envelope.session);
    backup(envelope);
    check(await readChatOrNull(id));
    const r = await strata('DELETE', chatPath(id), {headers:{'x-strata-base-rev':raw}});
    counts.delete(id);
    if (r?.removed !== true || (r.id != null && r.id !== id)) {
      throw new Fail(502,'delete-unverified','Strata did not confirm the deletion. Sync again to check the chat.');
    }
    await dropPictures(id).catch(() => {});
    log('deleted chat ' + id);
    return { id, removed: true };
  });
}


// ======================= 1.2.0: agent turns, approvals, commands =======================
const MODES = [
  { value: 'chat', label: 'Chat only' }, { value: 'manual', label: 'Ask first' },
  { value: 'plan', label: 'Read only' }, { value: 'bypass', label: 'Auto' },
];
const MODE_VALUES = MODES.map(m => m.value);
const THINKING_STORED = ['Off', 'Low', 'Medium', 'High', 'Max', 'X-High'];
const maxThinkingBudget = 1048576;
const BUDGETS = [0, 2048, 4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, maxThinkingBudget]
  .map(value => ({value, label: value === 0 ? 'No limit' : value === maxThinkingBudget ? '1M' : (value / 1024) + 'K'}));
function validBudget(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maxThinkingBudget;
}
function checkedBudget(value, code) {
  if (!validBudget(value)) throw new Fail(400, code, 'thinkingBudget must be an integer from 0 to 1048576.');
  return value;
}
const THINK_FAMILIES = {
  qwen4: { levels: ['Off', 'Low', 'High', 'X-High'], default: 'High' },
  hy4: { levels: ['Off', 'High', 'Max'], default: 'High' },
  ling32: { levels: ['Off', 'High'], default: 'Off' },
  inkling: { levels: ['Off', 'Low', 'Medium', 'High', 'Max'], default: 'Low' },
  default: { levels: ['Off', 'Low', 'Medium', 'High', 'Max'], default: 'Medium' },
};
function thinkFamily(x) {
  const arch = str(x?.arch), names = [x?.model, x?.modelId, x?.apiModelId, x?.id].map(str).join(' ');
  if (arch === 'qwen4exp_q4_lite' || /qwen4-35b-a3b/i.test(names)) return 'qwen4';
  if (arch === 'hy4flash' || /hy4-flash/i.test(names)) return 'hy4';
  if (arch === 'ling32' || /ling-3\.2-air/i.test(names)) return 'ling32';
  if (arch === 'inkling2_loop' || /inkling-2-mini/i.test(names)) return 'inkling';
  return 'default';
}
const thinkInfo = x => { const family = thinkFamily(x); return { family, thinkingLevels: THINK_FAMILIES[family].levels, defaultThinking: THINK_FAMILIES[family].default }; };
const SLASH_COMMANDS = [
  { command: '/goal', usage: '/goal [text|status|pause|resume|clear|edit <text>|complete]', backend: true, hint: 'Set a goal and let the assistant keep working until it is done' },
  { command: '/plan', usage: '/plan <task>', backend: true, hint: 'Have the assistant write a plan first; nothing runs until you approve it' },
  { command: '/research', usage: '/research <topic>', backend: true, hint: 'Search the web, read the pages and answer with sources' },
  { command: '/compact', usage: '/compact', backend: true, hint: 'Summarize the older messages so the chat is faster and has room again' },
  { command: '/loop', usage: '/loop <10m> <message> | /loop stop', backend: false, hint: 'Desktop window only (a timer in Strata\'s window)' },
  { command: '/time-skip', usage: '/time-skip <change>', backend: false, hint: 'Desktop window only' },
];

function modelsView12(n) {
  const v = modelsView(n);
  const inst = new Map((n.instances ?? []).map(i => [i.id, i]));
  const installed = new Map((n.installed?.models ?? []).map(m => [m.model, m]));
  v.instances = v.instances.map(i => {
    const raw = inst.get(i.instanceId);
    const context = raw?.metrics?.engine?.max_context ?? i.context ?? null;
    return { ...i, context, context_length: context, arch: raw?.arch ?? null, ...thinkInfo({ arch: raw?.arch, model: i.modelId, apiModelId: i.apiModelId }) };
  });
  v.models = v.models.map(m => ({ ...m, context_length: m.context ?? null, ...thinkInfo({ ...(installed.get(m.modelId) ?? {}), model: m.modelId }) }));
  return v;
}
async function capabilities() {
  let n = null;
  try { n = await native(); } catch (e) { if (e.code !== 'strata-offline') throw e; }
  const v = n ? modelsView12(n) : { instances: [], models: [] };
  const active = v.instances.find(i => i.isDefault && i.status === 'ready') ?? v.instances.find(i => i.status === 'ready') ?? null;
  const activeModel = active ? { instanceId: active.instanceId, modelId: active.modelId, label: active.label, family: active.family, thinkingLevels: active.thinkingLevels, defaultThinking: active.defaultThinking, context: active.context, context_length: active.context_length, vision: active.vision } : null;
  return {
    version: VERSION, strataReachable: !!n, modes: MODES, thinkingBudgets: BUDGETS, maxThinkingBudget, thinkingLevels: { stored: THINKING_STORED },
    models: v.models.map(m => ({ modelId: m.modelId, label: m.label, loaded: m.loaded, family: m.family, thinkingLevels: m.thinkingLevels, defaultThinking: m.defaultThinking, context: m.context, context_length: m.context_length })),
    activeModel, context_length: activeModel?.context_length ?? null, slashCommands: SLASH_COMMANDS,
    features: { agentStream: true, attach: true, pending: true, approve: true, answer: true, stop: true, modeSwitch: true, goal: true, plan: true, preferences: true, agentTurnFlag: true },
  };
}

class Stream { constructor(run) { this.run = run; } }
const chatIdOf = b => str(b?.sessionId) || str(b?.chatId);
function needChatId(b) {
  const id = chatIdOf(b);
  if (!CHAT_ID.test(id) || RESERVED.has(id.toLowerCase())) throw new Fail(400, 'bad-id', 'That is not a chat id.');
  return id;
}
function checkImages(images) {
  if (images == null) return undefined;
  if (!Array.isArray(images) || images.length > 4) throw new Fail(400, 'bad-image', 'Attach up to four pictures per message.');
  return images.map(i => {
    const url = typeof i === 'string' ? i : str(i?.url);
    if (!IMAGE.test(url)) throw new Fail(400, 'bad-image', 'Pictures must be PNG, JPEG or WebP.');
    if (Buffer.byteLength(url.split(',')[1], 'base64') > 6 * 1024 * 1024) throw new Fail(400, 'bad-image', 'Choose pictures smaller than 6 MB.');
    return { url, name: typeof i === 'object' && i ? str(i.name).slice(0, 256) || 'Picture' : 'Picture' };
  });
}
function prefsOf(session) {
  const p = session?.preferences && typeof session.preferences === 'object' ? session.preferences : {};
  return { mode: MODE_VALUES.includes(p.mode) ? p.mode : 'manual', thinking: THINKING_STORED.includes(p.thinking) ? p.thinking : null, thinkingBudget: validBudget(p.thinkingBudget) ? p.thinkingBudget : 0 };
}
/** Make sure the chat exists on the computer, and fill mode/thinking from its saved preferences when the phone did not say. */
async function prepareTurn(id, body, out) {
  let envelope = await readChatOrNull(id);
  if (!envelope) {
    await writeChat(id, { create: true, ...(body.folderId ? { folderId: body.folderId } : {}), ...(body.mode || body.thinking || body.thinkingBudget != null ? { preferences: pickPrefs(body) } : {}) }, { mustCreate: true });
    envelope = await readChatOrNull(id);
    if (!envelope) throw unverifiedChat();
  }
  const saved = prefsOf(envelope.session);
  if (out.mode === undefined) out.mode = saved.mode;
  if (out.thinking === undefined && saved.thinking) out.thinking = saved.thinking;
  if (out.thinkingBudget === undefined) out.thinkingBudget = saved.thinkingBudget;
  if (out.workspaceId === undefined) {
    const fid = body.folderId ?? (envelope ? folderIdOf(await workspaceList(), str(envelope.session?.workspace)) : null);
    if (typeof fid === 'string' && FOLDER_ID.test(fid)) out.workspaceId = fid;
  }
}
function turnFields(body) {
  const out = {};
  if (body.mode !== undefined) { if (!MODE_VALUES.includes(body.mode)) throw new Fail(400, 'bad-mode', 'mode is chat, manual, plan or bypass.'); out.mode = body.mode; }
  if (body.thinking !== undefined) {
    const t = THINKING_STORED.find(x => x.toLowerCase() === str(body.thinking).toLowerCase());
    if (!t) throw new Fail(400, 'bad-thinking', 'thinking is Off, Low, Medium, High, Max or X-High.');
    out.thinking = t;
  }
  if (body.thinkingBudget !== undefined) out.thinkingBudget = checkedBudget(body.thinkingBudget, 'bad-budget');
  if (Array.isArray(body.history)) out.history = body.history.filter(h => h && typeof h === 'object' && ['user', 'assistant', 'system'].includes(h.role)).slice(-400);
  const images = checkImages(body.images);
  if (images?.length) out.images = images;
  if (typeof body.nativeModelId === 'string' && body.nativeModelId.length <= 200) out.nativeModelId = body.nativeModelId;
  if (typeof body.workspaceId === 'string' && FOLDER_ID.test(body.workspaceId)) out.workspaceId = body.workspaceId;
  return out;
}

/** Forward a streaming POST to Strata and pipe its NDJSON back unchanged. The phone leaving only detaches (Strata keeps the turn running). */
function proxyStream(path, payload) {
  return new Stream((req, res) => new Promise(done => {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const up = http.request({ ...STRATA, method: 'POST', path, headers: { host: STRATA.host + ':' + STRATA.port, 'x-strata-client': 'stratachat-bridge', 'x-strata-window': 'stratachat-bridge', 'content-type': 'application/json', 'content-length': data.length } }, ur => {
      if (ur.statusCode !== 200) {
        const parts = [];
        ur.on('data', c => parts.push(c));
        ur.on('end', () => {
          let json = null; try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* not JSON */ }
          const status = [400, 403, 404, 409, 413, 507].includes(ur.statusCode) ? ur.statusCode : 502;
          send(res, status, { error: String(json?.error || 'Strata refused the request.').slice(0, 400), code: json?.code || (status === 404 ? 'no-turn' : 'strata-error') });
          done();
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', connection: 'keep-alive' });
      res.flushHeaders?.();
      ur.on('data', c => { if (!res.write(c)) { ur.pause(); res.once('drain', () => ur.resume()); } });
      ur.on('end', () => { res.end(); done(); });
      ur.on('error', () => { res.end(); done(); });
    });
    up.setTimeout(0);
    up.on('error', () => { if (!res.headersSent) send(res, 503, { error: 'Strata is not running on the computer.', code: 'strata-offline' }); else res.end(); done(); });
    res.on('close', () => { if (!res.writableEnded) up.destroy(); });
    up.end(data);
  }));
}

async function agentStream(body, { attach = false } = {}) {
  if (!body || typeof body !== 'object') throw new Fail(400, 'bad-json', 'The request must be JSON.');
  const id = needChatId(body);
  if (attach) return proxyStream('/api/chat/attach', { sessionId: id, ...(typeof body.requestId === 'string' ? { requestId: body.requestId.slice(0, 128) } : {}) });
  const out = { sessionId: id, ...turnFields(body) };
  let path = '/api/chat/stream';
  if (typeof body.planId === 'string' && body.planId) { path = '/api/plan/start-goal'; out.planId = body.planId.slice(0, 128); out.message = '/plan start'; }
  else if (body.goalAction === 'resume') { out.goalAction = 'resume'; out.message = '/goal resume'; }
  else {
    const message = str(body.message).trim();
    if (!message) throw new Fail(400, 'bad-message', 'message is required');
    if (message.length > 400000) throw new Fail(413, 'too-big', 'The message is too long.');
    if (/^\/loop(?:\s|$)/i.test(message)) throw new Fail(400, 'desktop-only', '/loop only works in Strata\'s window on the computer.');
    out.message = message;
  }
  await prepareTurn(id, body, out);
  log('agent turn ' + id + ' mode ' + out.mode + (out.thinking ? ' thinking ' + out.thinking : '') + (path !== '/api/chat/stream' ? ' plan' : ''));
  return proxyStream(path, out);
}

async function pending(query) {
  const chatId = query.get('chatId');
  if (chatId !== null) { needChatId({ chatId }); return strata('GET', '/api/agent/pending?chatId=' + encodeURIComponent(chatId)); }
  return strata('GET', '/api/agent/pending');
}
async function approve(body) {
  const id = needChatId(body);
  if (body?.decision !== undefined) {
    const toolId = str(body.toolId) || str(body.callId);
    if (!toolId || toolId.length > 300 || !['approve', 'deny'].includes(body.decision)) throw new Fail(400, 'bad-approval', 'toolId and decision (approve or deny) are required.');
    log('approval ' + body.decision + ' in ' + id);
    return strata('POST', '/api/chat/approval', { body: { sessionId: id, toolId, decision: body.decision } });
  }
  const callId = str(body?.callId);
  if (!callId || callId.length > 300 || !(Array.isArray(body?.answers) || body?.skip === true)) throw new Fail(400, 'bad-approval', 'Send decision with toolId, or callId with answers (or skip).');
  return strata('POST', '/api/chat/answer', { body: { sessionId: id, callId, answers: Array.isArray(body.answers) ? body.answers : [], skip: body.skip === true } });
}
async function stopTurn(body) { const id = needChatId(body); log('stop turn ' + id); return strata('POST', '/api/chat/stop', { body: { sessionId: id }, timeout: 120000 }); }
async function switchMode(body) {
  const id = needChatId(body);
  if (!['manual', 'plan', 'bypass'].includes(body?.mode)) throw new Fail(400, 'bad-mode', 'mode is manual, plan or bypass.');
  return strata('POST', '/api/chat/mode', { body: { sessionId: id, mode: body.mode } });
}

async function command(body) {
  if (!body || typeof body !== 'object') throw new Fail(400, 'bad-json', 'The request must be JSON.');
  const id = needChatId(body);
  let message = str(body.message).trim();
  let cmd = str(body.command).trim().toLowerCase().replace(/^\//, '');
  let line = typeof body.line === 'string' ? body.line.trim() : null;
  if (!cmd && message) { const m = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(message); if (m) { cmd = m[1].toLowerCase(); if (line === null) line = (m[2] ?? '').trim(); } }
  let action = str(body.action).trim().toLowerCase();
  if (cmd === 'loop') throw new Fail(400, 'desktop-only', '/loop only works in Strata\'s window on the computer.');
  const q = 'chatId=' + encodeURIComponent(id);
  if (cmd === 'goal') {
    if (!action) action = line === null || line === '' || /^status$/i.test(line) ? 'status' : /^(pause|clear|edit|resume|complete)$/i.test(line) ? line.toLowerCase() : /^edit\s/i.test(line) ? 'edit' : 'create';
    if (action === 'stop') action = 'pause';
    if (action === 'status') return { goal: (await strata('GET', '/api/goal?' + q)).goal ?? null };
    if (['pause', 'clear', 'edit'].includes(action)) {
      const text = str(body.text) || (action === 'edit' && line ? line.replace(/^edit\s+/i, '') : '');
      return strata('POST', '/api/goal/' + action, { body: { chatId: id, ...(text ? { text } : {}) } });
    }
    if (action === 'resume') message = '/goal resume';
    else if (action === 'complete') message = '/goal complete';
    else message = '/goal ' + (str(body.text) || (line && !/^create$/i.test(line) ? line : '')).trim();
    if (message === '/goal') throw new Fail(400, 'bad-command', 'Type the goal.');
  } else if (cmd === 'plan') {
    if (action === 'status' || (!action && (line === null || line === '') && typeof body.planId !== 'string')) return { plan: (await strata('GET', '/api/plan?sessionId=' + encodeURIComponent(id))).plan ?? null };
    if (['approve', 'reject', 'edit'].includes(action)) return strata('POST', '/api/plan/' + action, { body: { sessionId: id, planId: typeof body.planId === 'string' ? body.planId : null, ...(body.steps !== undefined ? { steps: body.steps } : {}), ...(body.title !== undefined ? { title: body.title } : {}) } });
    if (action === 'start') { if (typeof body.planId !== 'string') throw new Fail(400, 'bad-command', 'planId is required.'); return agentStream({ ...body, sessionId: id, planId: body.planId }); }
    message = '/plan ' + (str(body.text) || line || '').trim();
    if (message === '/plan') throw new Fail(400, 'bad-command', 'Type what the plan is for.');
  } else if (cmd === 'research') {
    message = '/research ' + (str(body.text) || line || '').trim();
    if (message === '/research') throw new Fail(400, 'bad-command', 'Type what to research.');
  } else if (cmd === 'compact') message = '/compact';
  else if (!message) throw new Fail(400, 'bad-command', 'Unknown command.');
  return agentStream({ ...body, sessionId: id, message, planId: undefined, goalAction: undefined });
}

// preferences on chat writes
function pickPrefs(body) {
  const src = body?.preferences && typeof body.preferences === 'object' ? body.preferences : body;
  const out = {};
  for (const k of ['mode', 'thinking', 'thinkingBudget']) if (src?.[k] !== undefined) out[k] = src[k];
  return out;
}
function cleanPreferences(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Fail(400, 'bad-preferences', 'preferences must be an object.');
  const out = {};
  if (value.mode !== undefined) { if (!MODE_VALUES.includes(value.mode)) throw new Fail(400, 'bad-preferences', 'mode is chat, manual, plan or bypass.'); out.mode = value.mode; }
  if (value.thinking !== undefined) {
    const t = THINKING_STORED.find(x => x.toLowerCase() === str(value.thinking).toLowerCase());
    if (!t) throw new Fail(400, 'bad-preferences', 'thinking is Off, Low, Medium, High, Max or X-High.');
    out.thinking = t;
  }
  if (value.thinkingBudget !== undefined) out.thinkingBudget = checkedBudget(value.thinkingBudget, 'bad-preferences');
  return out;
}

// ---- HTTP ------------------------------------------------------------------
function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', c => { size += c.length; if (size > max) { reject(new Fail(413, 'too-big', 'The request is too big.')); req.pause(); } else parts.push(c); });
    req.on('error', reject);
    req.on('end', () => { try { resolve(size ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new Fail(400, 'bad-json', 'The request must be JSON.')); } });
  });
}
class Picture { constructor(file) { Object.assign(this, file); } }

// Only the explicitly exported directory. Subdirectories require a second opt-in.
const exportTypes = /\.(pdf|md|markdown|txt|docx|swift|py|js|ts|mjs|jsx|tsx|java|c|cpp|h|go|rs|kt|sql|css|html|jpe?g|png|heic|webp)$/i;
async function* publishedFiles(base, recursive, sub = '', depth = 0) {
  const folder = join(base, sub);
  if (await realpath(folder) !== folder) return;
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (/^[.~]/.test(entry.name) || /[\\/:\x00-\x1f]/.test(entry.name)) continue;
    const name = sub ? sub + '/' + entry.name : entry.name;
    const path = join(base, name);
    if (entry.isDirectory() && recursive && depth < 8) {
      const dir = await lstat(path);
      if (dir.isDirectory() && !dir.isSymbolicLink()) yield* publishedFiles(base, recursive, name, depth + 1);
    } else if (entry.isFile() && exportTypes.test(name)) {
      yield { path, name };
    }
  }
}
// Ephemeral lookup for downloads following a listing. The stat and path are rechecked on every read.
let publishedByID = new Map();
async function libraryFiles(wanted, provider) {
  const dir = provider ? provider.folder : process.env.STRATA_LIBRARY_DIR;
  const recursive = !provider && process.env.STRATA_LIBRARY_RECURSIVE === '1';
  const missing = () => new Fail(404, 'no-file', 'Document unavailable. Refresh the list.');
  if (!dir) {
    if (wanted) throw missing();
    return { enabled: false, files: [] };
  }
  if (!isAbsolute(dir) || !(await lstat(dir)).isDirectory()) throw new Fail(400, 'bad-directory', 'STRATA_LIBRARY_DIR');
  const root = await realpath(dir);
  if (dirname(root) === root) throw new Fail(400, 'bad-directory', 'STRATA_LIBRARY_DIR');
  const files = [];
  const source = createHash('sha256').update(root).digest('hex');
  const next = new Map();
  const known = wanted && publishedByID.get(wanted);
  const candidates = known?.source === source && (recursive || !known.name.includes('/'))
    ? [known] : publishedFiles(root, recursive);
  for await (const { path, name } of candidates) {
    const stat = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 20 * 1024 * 1024) continue;
    const id = createHash('sha256').update(JSON.stringify([source, name, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs])).digest('hex');
    if (!wanted) {
      files.push({ id, name, size: stat.size });
      if (next.size < 10000) next.set(id, { source, path, name });
      continue;
    }
    if (wanted !== id) continue;
    if (await realpath(path) !== path) throw missing();
    const handle = await open(path, 'r');
    try {
      const cur = await handle.stat();
      if (await realpath(path) !== path || !cur.isFile() || cur.nlink !== 1 || cur.ino !== stat.ino ||
          cur.dev !== stat.dev || cur.size !== stat.size || cur.mtimeMs !== stat.mtimeMs || cur.ctimeMs !== stat.ctimeMs) throw missing();
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw missing();
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs) throw missing();
      return new Picture({ bytes, type: 'application/octet-stream' });
    } finally { await handle.close(); }
  }
  if (wanted) throw missing();
  publishedByID = next;
  return { enabled: true, source, files };
}
function send(res, status, value) {
  if (res.headersSent) return res.end();
  if (value instanceof Picture) {
    res.writeHead(200, { 'content-type': value.type, 'content-length': value.bytes.length, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    return res.end(value.bytes);
  }
  const data = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store', ...(status === 413 ? { connection: 'close' } : {}) });
  res.end(data);
}
// A single background file transfer. JSON whitespace keeps idle connections open.
// Disconnecting the reader must never cancel or resubmit the inference.
// iOS background downloads follow redirects automatically. Authorize one
// read of one status-only receipt without handing the system a server key.
const receiptTickets = new Map();
function issueReceiptTicket(tasks, id) {
  tasks.open();
  const job = tasks.read(id);
  const time = Date.now();
  for (const [key, entry] of receiptTickets) {
    if (entry.expires <= time) receiptTickets.delete(key);
  }
  if (receiptTickets.size >= 256) throw new Fail(429, 'busy', 'Too many outstanding receipts.');
  const token = randomBytes(32).toString('base64url');
  receiptTickets.set(token, { tasks, id:job.id, job:new WeakRef(job), expires:time + 600000 });
  return { token };
}
function useReceiptTicket(req, tasks, method, path) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('TapMyAIReceipt ')) return null;
  const token = auth.slice('TapMyAIReceipt '.length);
  const entry = receiptTickets.get(token);
  if (!entry || entry.tasks !== tasks || entry.expires <= Date.now() || method !== 'GET' ||
      path !== '/bridge/tasks/' + entry.id + '/receipt') {
    throw new Fail(401, 'bad-receipt', 'Request a new status ticket.');
  }
  // Consume before opening the stream. An interrupted download needs a new ticket.
  receiptTickets.delete(token);
  const job = tasks.read(entry.id);
  if (entry.job.deref() !== job) throw new Fail(401, 'bad-receipt', 'Request a new status ticket.');
  return receipt(job);
}
let watchers = 0;
function receipt(job) {
  if (watchers >= 24) throw new Fail(429, 'busy', 'Too many status downloads.');
  return new Stream(async (_req, res) => {
    if (res.destroyed) return;
    watchers++;
    try {
      res.writeHead(200, { 'content-type':'application/json', 'cache-control':'private, no-store', 'x-accel-buffering':'no' });
      res.write(' ');
      await new Promise(resolve => {
        let ticks = 0;
        const check = () => {
          if (res.destroyed) return finish();
          if (job.state !== 'queued' && job.state !== 'running') {
            const { id, state, tokens, seconds } = job;
            res.end(JSON.stringify({ id, state, tokens, seconds }));
            finish();
          } else if (++ticks % 15 === 0) res.write('\n');
        };
        const timer = setInterval(check, 1000);
        function finish() {
          clearInterval(timer);
          res.off('close', finish);
          resolve();
        }
        res.on('close', finish);
        check();
      });
    } finally { watchers--; }
  });
}

// Short-lived, one-use workflow permits. The phone authenticates separately
// to every selected service. No API keys are copied into a workflow payload.
const permits = new Map();
function permit(jobID, owner, service) {
  if (typeof jobID !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(jobID) ||
      typeof owner !== 'string' || !(local.has(owner) || (owner === 'strata' && strataEnabled)) || owner === service)
    throw new Fail(400,'bad-grant','Invalid workflow destination.');
  for (const [key,entry] of permits) if (entry.expires <= Date.now()) permits.delete(key);
  if (permits.size >= 256) throw new Fail(429,'busy','Too many authorizations.');
  const grant = randomUUID();
  permits.set(grant,{jobID,owner,service,expires:Date.now()+120000});
  return { grant };
}
function workflow(body, owner) {
  const deny = () => new Fail(403,'workflow-access','Authorize every selected service first.');
  const invalid = () => new Fail(400,'bad-workflow','Check workflow steps, models and instructions.');
  if (!Array.isArray(body?.steps) || !body.steps.length || body.steps.length > 8) throw invalid();
  const used = new Set();
  const steps = body.steps.map(step => {
    const {service,model,role,system} = step || {};
    const target = local.get(service);
    if ((!target && !(service === 'strata' && strataEnabled)) ||
        typeof model !== 'string' || model.length > 400 || (target && !model.trim()) ||
        !['research','draft','analysis','challenge','review','report','custom'].includes(role) ||
        typeof system !== 'string' || !system.trim() || Buffer.byteLength(system) > 20000) throw invalid();
    if (service !== owner) {
      const grant = body.grants?.[service];
      const auth = permits.get(grant);
      if (!auth || auth.service !== service || auth.owner !== owner ||
          auth.jobID !== body.id || auth.expires <= Date.now()) throw deny();
      used.add(grant);
    }
    let key;
    if (target) key = target.upstreamKey();
    else {
      try { key = strataKey(); } catch { /* fail closed */ }
      if (!key) throw new Fail(503,'no-key','Check Strata settings.');
    }
    return { service,model,role,system,key,target:target?.tasks ?? strataTasks };
  });
  return {steps,used};
}

async function route(req, method, path, query, key, provider) {
  const tasks = provider?.tasks ?? strataTasks;
  if (method === 'GET' && path === '/bridge/library') return libraryFiles(undefined, provider);
  const doc = /^\/bridge\/library\/([a-f0-9]{64})$/.exec(path);
  if (method === 'GET' && doc) return libraryFiles(doc[1], provider);
  if (path === '/bridge/machine' && method === 'GET') {
    tasks.open();
    const active = [...tasks.jobs.values()].filter(j => ['queued','running'].includes(j.state));
    return { ...await machine(), running: active.length, tasks: active.map(({ model, state, seconds, tokens }) => ({ model, state, seconds, tokens })) };
  }
  if (path === '/bridge/tasks/download' && method === 'POST') {
    if (!provider?.downloads) throw new Fail(403,'downloads-disabled','Enable downloads locally for this service.');
    const body = await readBody(req,4096);
    tasks.open();
    return tasks.snapshot(tasks.requestDownload(body,provider.name,provider.upstreamKey()));
  }
  if (path === '/bridge/tasks/grant' && method === 'POST') {
    const body = await readBody(req,4096);
    return permit(body?.id,body?.owner,provider?.name ?? 'strata');
  }
  if (method === 'POST' && ['/bridge/tasks','/bridge/tasks/context','/bridge/tasks/workflow'].includes(path)) {
    tasks.open();
    const context = path.endsWith('/context');
    const plan = path.endsWith('/workflow');
    const body = await readBody(req,context ? 32 * 1024 * 1024 : 1024 * 1024);
    if (tasks.jobs.has(body?.id)) return tasks.snapshot(tasks.read(body.id));
    if (plan) {
      const {steps,used} = workflow(body,provider?.name ?? 'strata');
      const job = tasks.submit({id:body.id,model:steps[0].model,prompt:body.prompt},undefined,{steps});
      for (const grant of used) permits.delete(grant);
      return tasks.snapshot(job);
    }
    if (provider && (typeof body?.model !== 'string' || !body.model.trim())) throw new Fail(400,'bad-model','Select a model first.');
    return tasks.snapshot(tasks.submit(body, provider ? provider.upstreamKey() : key, {context:context ? body : undefined}));
  }
  const ticket = /^\/bridge\/tasks\/([0-9a-f-]{36})\/receipt-ticket$/i.exec(path);
  if (method === 'POST' && ticket) return issueReceiptTicket(tasks, ticket[1]);
  const task = /^\/bridge\/tasks\/([0-9a-f-]{36})(\/cancel|\/receipt)?$/i.exec(path);
  if (task) {
    tasks.open();
    if (method === 'POST' && task[2] === '/cancel') return tasks.cancel(task[1]);
    if (method === 'GET' && task[2] === '/receipt') return receipt(tasks.read(task[1]));
    if (method === 'GET' && !task[2]) return tasks.snapshot(tasks.read(task[1]));
    if (method === 'DELETE' && !task[2]) return tasks.remove(task[1]);
  }
  if (method === 'GET' && path === '/bridge/health') return { ok: true, version: VERSION, features:['context','workflow','shared-queue',...(provider?.downloads ? ['download'] : [])] };
  // No desktop chat, agent or Strata control routes for local model keys.
  if (provider) {
    if (method === 'GET' && path === '/bridge/status') {
      return { ok:true, version:VERSION, provider:provider.name, modelReachable:await localStatus(provider) };
    }
    throw new Fail(404,'not-found','Unsupported route.');
  }
  if (method === 'GET' && path === '/bridge/status') {
    try { const n = await native(); return { ok: true, version: VERSION, apiKeyConfigured: true, strataReachable: true, ...modelsView12(n) }; }
    catch (e) { if (e.code === 'strata-offline') return { ok: true, version: VERSION, apiKeyConfigured: true, strataReachable: false }; throw e; }
  }
  if (method === 'GET' && path === '/bridge/models') return modelsView12(await native());
  if (method === 'GET' && path === '/bridge/capabilities') return capabilities();
  if (method === 'POST' && path === '/bridge/agent/stream') return agentStream(await readBody(req));
  if (method === 'POST' && path === '/bridge/agent/attach') return agentStream(await readBody(req), { attach: true });
  if (method === 'GET' && path === '/bridge/agent/active') return strata('GET', '/api/chat/active');
  if (method === 'GET' && path === '/bridge/agent/pending') return pending(query);
  if (method === 'POST' && path === '/bridge/agent/approve') return approve(await readBody(req));
  if (method === 'POST' && path === '/bridge/agent/stop') return stopTurn(await readBody(req));
  if (method === 'POST' && path === '/bridge/agent/mode') return switchMode(await readBody(req));
  if (method === 'POST' && path === '/bridge/agent/command') return command(await readBody(req));
  if (method === 'POST' && (path === '/bridge/models/load' || path === '/bridge/models/unload')) {
    const body = await readBody(req);
    if (scheduler.busy) throw new Fail(409, 'busy', 'Background tasks are still running.');
    if (scheduler.switching) throw new Fail(409, 'operation-running', 'Model switch in progress.');
    scheduler.switching = true;
    let started;
    try {
      const result = await (path.endsWith('/load') ? loadModel(body) : unloadModel(body));
      if (result.started?.id && (result.job?.id === result.started.id ||
          ['queued','running'].includes(result.started.state))) started = result.started.id;
      return result;
    } finally {
      if (started) void monitorLoad(started);
      else scheduler.switching = false;
    }
  }
  const op = /^\/bridge\/operations\/([a-z0-9-]{1,64})\/cancel$/.exec(path);
  if (op && method === 'POST') return cancelLoad(op[1]);
  if (path === '/bridge/chats') {
    if (method === 'GET') return listChats();
    if (method === 'POST') {
      const body = await readBody(req);
      const id = str(body?.id);
      if (!CHAT_ID.test(id) || RESERVED.has(id.toLowerCase())) throw new Fail(400, 'bad-id', 'That is not a chat id.');
      return writeChat(id, body, { mustCreate: true });
    }
  }
  if (path === '/bridge/folders') {
    if (method === 'GET') return { folders: folderView(await workspaceList()) };
    if (method === 'POST') { const body = await readBody(req); return serial('*folders', () => createFolder(body)); }
  }
  const folder = /^\/bridge\/folders\/([^/]+)$/.exec(path);
  if (folder && FOLDER_ID.test(folder[1])) {
    if (method === 'PATCH') { const body = await readBody(req); return serial('*folders', () => renameFolder(folder[1], body)); }
    if (method === 'DELETE') return serial('*folders', () => deleteFolder(folder[1]));
  }
  const picture = /^\/bridge\/chats\/([^/]+)\/images\/([A-Za-z0-9_-]+\.(?:jpg|png|webp))$/.exec(path);
  if (picture && method === 'GET' && CHAT_ID.test(picture[1])) return new Picture(await pictureFile(picture[1], picture[2]));
  const move = /^\/bridge\/chats\/([^/]+)\/folder$/.exec(path);
  if (move && method === 'PUT' && CHAT_ID.test(move[1]) && !RESERVED.has(move[1].toLowerCase())) {
    const body = await readBody(req), id = body?.folderId ?? null;
    if (id !== null && !FOLDER_ID.test(str(id))) throw new Fail(400, 'bad-folder', 'That is not a folder id.');
    return moveChat(move[1], id);
  }
  const chat = /^\/bridge\/chats\/([^/]+)$/.exec(path);
  if (chat) {
    const id = chat[1];
    if (!CHAT_ID.test(id) || RESERVED.has(id.toLowerCase())) throw new Fail(400, 'bad-id', 'That is not a chat id.');
    if (method === 'GET') return readSyncedChat(id);
    if (method === 'PUT' || method === 'PATCH') return writeChat(id, await readBody(req));
    if (method === 'DELETE') return deleteChat(id, req);
  }
  throw new Fail(404, 'not-found', 'Not found.');
}
const server = http.createServer(async (req, res) => {
  const method = req.method ?? 'GET', path = String(req.url ?? '/').split('?')[0];
  try {
    if (req.headers.origin !== undefined) throw new Fail(403, 'browser', 'Web pages may not use this bridge.');
    if (path === '/bridge/pair' && method === 'POST') {
      const body = await readBody(req,4096);
      const result = redeemPairing(DIR,HOST,PORT,body,service => {
        if (service !== 'strata') return local.get(service)?.key;
        try { return strataEnabled && strataKey(); } catch { return null; }
      },Fail);
      return send(res,200,result);
    }
    const match = /^\/local\/([a-z]+)(\/.*)$/.exec(path);
    const provider = match && local.get(match[1]);
    if (match ? !provider : !strataEnabled) throw new Fail(404,'not-found','Service not enabled.');
    const endpoint = provider ? match[2] : path;
    const watch = useReceiptTicket(req, provider?.tasks ?? strataTasks, method, endpoint);
    if (watch) return await watch.run(req, res);
    const key = await requireKey(req, provider);
    // Paired Strata phones need only the Bridge port, even with a loopback-only API.
    if (!provider && endpoint.startsWith('/v1/')) {
      return await forward({name:'strata',host:apiHost,port:strataTasks.apiPort,upstreamKey:() => key},req,res,endpoint,readBody,Fail);
    }
    if (provider && !endpoint.startsWith('/bridge/')) return await forward(provider,req,res,endpoint,readBody,Fail);
    const expected = req.headers['x-tapmyai-instance'];
    if (expected !== undefined && expected !== instanceID) {
      throw new Fail(409, 'wrong-computer', 'Bridge identity changed. Add a separate server.');
    }
    const result = await route(req, method, endpoint, new URL(String(req.url ?? '/'), 'http://bridge').searchParams, key, provider);
    if (result instanceof Stream) return await result.run(req, res);
    send(res, 200, result);
  } catch (e) {
    const known = e instanceof Fail;
    if (!known) log('error ' + method + ' ' + path.slice(0, 80) + ' ' + String(e?.message).slice(0, 200));
    send(res, known ? e.status : 500, { error: known ? e.message : 'The bridge failed.', code: known ? e.code : 'bridge-error' });
  }
});
server.requestTimeout = 180000;
server.headersTimeout = 20000;
server.keepAliveTimeout = 15000;

// Tailscale may start after this program or drop its address: keep trying, and listen again when the address returns. The port is also the
// single-instance lock: a second copy waits quietly (and does nothing else) until the first one is gone.
let waiting = '', misses = 0;
const once = (kind, text) => { if (waiting !== kind) { waiting = kind; log(text); } };
const hasAddress = () => HOST === '127.0.0.1' || Object.values(os.networkInterfaces()).flat().some(a => a?.address === HOST);
const drop = () => { server.close(); server.closeAllConnections(); };
function listen() {
  if (server.listening) return;
  if (!hasAddress()) return once('address', 'waiting for ' + HOST);
  server.listen({ host: HOST, port: PORT, exclusive: true });
}
/** Ask this bridge itself through its Tailscale address: any answer means it can be reached. */
const reachable = () => new Promise(done => {
  const q = http.get({ host: HOST, port: PORT, path: '/bridge/health', agent: false, timeout: 5000 }, res => { res.resume(); done(true); });
  q.on('timeout', () => q.destroy(new Error('timeout')));
  q.on('error', () => done(false));
});
const stop = (why, e) => { log(why + ': ' + String(e?.stack ?? e).slice(0, 600)); process.exit(1); };
server.on('listening', () => { waiting = ''; misses = 0; log('bridge ' + VERSION + ' listening on ' + HOST + ':' + PORT + ' pid ' + process.pid); });
server.on('error', e => {
  if (e.code === 'EADDRINUSE') return once('port', 'port ' + PORT + ' is in use by another bridge; waiting for it, pid ' + process.pid);
  if (e.code === 'EADDRNOTAVAIL') return once('address', 'waiting for ' + HOST);
  stop('listen failed', e);
});
server.on('clientError', (e, socket) => socket.destroy());
process.on('uncaughtException', e => stop('uncaught', e));
process.on('unhandledRejection', e => stop('unhandled', e));
setInterval(() => {
  if (server.listening && !hasAddress()) { log(HOST + ' went away'); drop(); } else listen();
}, 3000);
setInterval(async () => {
  if (!server.listening) return;
  if (await reachable()) { misses = 0; return; }
  misses++;
  log('no answer from ' + HOST + ' (' + misses + ')');
  if (misses >= 4) stop('unreachable', 'restarting');
  if (misses >= 2 && server.listening) { drop(); setTimeout(listen, 500); }
}, 15000);
setInterval(() => { if (strataEnabled && server.listening) keepUploads(); }, 2000);
setInterval(() => { if (strataEnabled && server.listening) tidyPictures().catch(() => {}); }, 3600_000);
function cleanTasks() {
  const queues = [...local.values()].map(p => p.tasks);
  if (strataEnabled) queues.push(strataTasks);
  for (const tasks of queues) try {
    if (tasks.started) tasks.prune();
    else if (existsSync(tasks.directory)) tasks.open();
  } catch { log('Could not clean up task results.'); }
}
server.once('listening', cleanTasks);
setInterval(() => { if (server.listening) cleanTasks(); }, 3600_000);
listen();
