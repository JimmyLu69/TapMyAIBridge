// A pairing request can only be opened by a local user. The running Bridge
// compares a digest, consumes it once and never accepts a network-supplied URL.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { writeFileSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';
import { services } from './local.mjs';

const file = dir => join(dir, '.pair-once');
const lifetime = 180000;
const digest = token => createHash('sha256').update(token).digest();
export function issuePairing(dir, config, selection, time = Date.now()) {
  const host = config.STRATA_BRIDGE_HOST, port = Number(config.STRATA_BRIDGE_PORT);
  const allowed = services(config.TAPMYAI_SERVICES);
  const names = selection ? services(selection) : allowed;
  if (!isIPv4(host) || !(host === '127.0.0.1' || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || names.some(n => !allowed.includes(n))) {
    throw new Error('Check Bridge address and selected services.');
  }
  const token = randomBytes(24).toString('base64url');
  const saved = { host, port, names, expires:time + lifetime, hash:digest(token).toString('hex') };
  const temp = file(dir) + '.' + randomBytes(12).toString('hex');
  writeFileSync(temp,JSON.stringify(saved),{flag:'wx',mode:0o600});
  renameSync(temp,file(dir));
  return 'tapmyai://pair/' + host + '/' + port + '/' + names.join(',') + '/' + token;
}

export function redeemPairing(dir, host, port, body, keyFor, Fail, time = Date.now()) {
  // Synchronous check and unlink so concurrent redemptions in this process cannot interleave.
  const denied = () => new Fail(403,'pair-expired','Use a new pairing code from this computer.');
  let saved;
  try { saved = JSON.parse(readFileSync(file(dir),'utf8')); } catch { throw denied(); }
  if (saved?.host !== host || saved.port !== port || !(saved.expires > time && saved.expires <= time + lifetime) ||
      typeof body?.token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(body.token) ||
      !/^[a-f0-9]{64}$/.test(saved.hash) || !timingSafeEqual(digest(body.token), Buffer.from(saved.hash,'hex')) ||
      !Array.isArray(body.services) || !body.services.length || new Set(body.services).size !== body.services.length ||
      !body.services.every(n => typeof n === 'string' && saved.names.includes(n))) throw denied();
  const entries = body.services.map(service => {
    const key = keyFor(service);
    if (!key) throw new Fail(503,'pair-unavailable','Check the enabled services on the computer.');
    return {service,key};
  });
  try { unlinkSync(file(dir)); } catch { throw denied(); }
  return { entries };
}
