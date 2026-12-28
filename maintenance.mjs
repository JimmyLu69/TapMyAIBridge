// Local coordination between the service and its installer. No network control endpoint.
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function owner(path) {
  try {
    if (!lstatSync(path).isFile()) return true;
    const pid = Number(readFileSync(path, 'ascii'));
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH' && e.code !== 'ENOENT';
  }
}

// A request reserves the service before checking the installer lock. The
// installer takes the opposite side before inspecting reservations and queues.
export function activity(dir, scheduler) {
  const live = join(dir, '.bridge-active-' + process.pid);
  const lock = join(dir, '.maintenance');
  let count = 0, timer;
  function release() {
    if (count) return;
    if (scheduler.busy || scheduler.transfer || scheduler.switching) {
      timer = setTimeout(release, 500);
      timer.unref();
      return;
    }
    try { unlinkSync(live); } catch { /* installer will refuse while PID lives */ }
  }
  return function reserve() {
    if (!count) {
      clearTimeout(timer);
      if (!existsSync(live)) writeFileSync(live, String(process.pid), {flag:'wx', mode:0o600});
    }
    count++;
    const done = () => { count--; release(); };
    if (!owner(lock)) return done;
    done();
    return null;
  };
}

export function hasPendingWork(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir,name);
    if (/^\.bridge-active-\d+$/.test(name) && owner(path)) return true;
    if (!/^task-results(?:-[a-z0-9]+)?$/.test(name)) continue;
    if (!lstatSync(path).isDirectory()) return true;
    for (const file of readdirSync(path)) {
      if (!/^[a-f0-9-]{36}\.json$/i.test(file)) continue;
      const record = join(path,file);
      if (!lstatSync(record).isFile()) return true;
      const {state} = JSON.parse(readFileSync(record,'utf8'));
      if (state === 'queued' || state === 'running') return true;
    }
  }
  return false;
}

function busy(message) {
  return Object.assign(new Error(message), {code:'BRIDGE_BUSY'});
}

export function requireIdle(dir) {
  if (hasPendingWork(dir)) throw busy('Bridge busy. Wait for active requests and tasks to finish. / 请等对话、下载和后台任务结束后再试。');
}

export async function maintain(dir, operation) {
  const lock = join(dir,'.maintenance');
  try {
    writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw busy('Another maintenance operation holds .maintenance. / 正在维护，请稍后重试。');
  }
  try {
    requireIdle(dir);
    return await operation();
  } finally { unlinkSync(lock); }
}
