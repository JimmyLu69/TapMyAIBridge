// The installer runs locally as the signed-in desktop user. No npm packages.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, lstatSync } from 'node:fs';
import { isIPv4, createConnection } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

import { createInterface } from 'node:readline/promises';
import { services, defaults, settingsForLocal, phoneKey } from './local.mjs';

import { issuePairing } from './pairing.mjs';
import qrcode from './qrcode.mjs';

export function pairingArt(link) {
  const qr = qrcode(0,'M');
  qr.addData(link);
  qr.make();
  return qr.createASCII(1,4);
}

function showPairing(config, selection) {
  if (!process.stdout.isTTY) throw new Error('Run pair in an interactive terminal. Do not send codes to log files.');
  const link = issuePairing(dir,config,selection);
  const art = pairingArt(link);
  console.log('TapMyAI: scan in Settings or paste the link. Private, single use, expires in 3 minutes.');
  // The half-block renderer uses the foreground for white. Preserve a white
  // quiet zone even on terminals with a light background.
  if (process.stdout.columns && process.stdout.columns < art.indexOf('\n')) {
    console.log('Widen this window and run pair again for a QR code, or paste the link below.');
  } else if (process.stdout.hasColors?.()) {
    console.log(art.split('\n').map(line => '\x1b[97;40m' + line + '\x1b[0m').join('\n'));
  } else {
    console.log(art);
  }
  console.log(link);
}

const here = dirname(fileURLToPath(import.meta.url));
const me = process.platform;
const home = homedir();
// Reuse the original data directory and service identity when upgrading a managed 1.6 install.
export function installIdentity(base, windows, exists = existsSync) {
  const oldDir = join(base, windows ? 'StrataChatBridge' : '.stratachat-bridge');
  const newDir = join(base, windows ? 'TapMyAIBridge' : '.tapmyai-bridge');
  const legacy = exists(oldDir);
  if (legacy && exists(newDir)) throw new Error('Both Bridge directories exist. Resolve the duplicate before continuing.');
  const name = legacy ? 'StrataChatBridge' : 'TapMyAIBridge';
  return {
    dir: legacy ? oldDir : newDir, name,
    label: 'io.github.jimmylu69.' + name.toLowerCase(),
    linuxUnit: legacy ? 'stratachat-bridge.service' : 'tapmyai-bridge.service',
    marker: name + ' managed install v1',
  };
}
const {dir, name: taskName, label, linuxUnit, marker} = installIdentity(
  me === 'win32' ? process.env.LOCALAPPDATA : home, me === 'win32');
const configFile = join(dir, 'bridge-config.json');
const portDefaults = {STRATA_PORT:'47831', STRATA_API_PORT:'47832', STRATA_BRIDGE_PORT:'47835'};

export function tailAddress(value) {
  if (!value || !isIPv4(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

export function pickAddress(explicit, cli, interfaces) {
  const local = Object.values(interfaces).flat().map(a => a.address);
  if (explicit === '127.0.0.1') return explicit;
  if (explicit) {
    if (!tailAddress(explicit) || !local.includes(explicit)) throw new Error('Invalid or unavailable STRATA_BRIDGE_HOST.');
    return explicit;
  }
  if (tailAddress(cli) && local.includes(cli)) return cli;
  const matches = Object.entries(interfaces).filter(([name]) => /^tailscale/i.test(name))
    .flatMap(([, entries]) => entries.map(e => e.address)).filter(tailAddress);
  if (matches.length === 1) return matches[0];
  throw new Error('Connect Tailscale first. If its CLI is not available, set STRATA_BRIDGE_HOST to this computer’s Tailscale IPv4.');
}

function tailscaleIP() {
  const candidates = me === 'win32' ? [join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')] :
    ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale',
     '/usr/local/bin/tailscale', '/usr/bin/tailscale', '/snap/bin/tailscale'];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const r = spawnSync(file, ['ip','-4'], {encoding:'utf8', timeout:4000, env:{...process.env, TAILSCALE_BE_CLI:'1'}});
    if (!r.status && tailAddress(r.stdout?.trim())) return r.stdout.trim();
  }
  return '';
}

export function configuration(env, old, host, userHome) {
  const config = {STRATA_BRIDGE_HOST:host};
  for (const [key, fallback] of Object.entries(portDefaults)) {
    const value = env[key] ?? old[key] ?? fallback;
    if (!/^\d{1,5}$/.test(value) || +value < 1 || +value > 65535) throw new Error('Bad port: ' + key);
    config[key] = String(+value);
  }
  if (new Set(Object.keys(portDefaults).map(k => config[k])).size !== 3) throw new Error('Ports must be distinct.');
  config.STRATA_HOME = env.STRATA_HOME || old.STRATA_HOME || join(userHome, '.strata');
  if (!isAbsolute(config.STRATA_HOME)) throw new Error('STRATA_HOME must be absolute.');
  config.STRATA_API_HOST = env.STRATA_API_HOST || old.STRATA_API_HOST || '127.0.0.1';
  if (config.STRATA_API_HOST !== host && config.STRATA_API_HOST !== '127.0.0.1') {
    throw new Error('STRATA_API_HOST must be loopback or this computer’s Tailscale IPv4.');
  }
  const library = env.STRATA_LIBRARY_DIR ?? old.STRATA_LIBRARY_DIR;
  if (library) {
    if (!isAbsolute(library) || resolve(library) === userHome || dirname(resolve(library)) === resolve(library) ||
        !lstatSync(library).isDirectory()) throw new Error('Choose a dedicated STRATA_LIBRARY_DIR.');
    config.STRATA_LIBRARY_DIR = library;
    config.STRATA_LIBRARY_RECURSIVE = (env.STRATA_LIBRARY_RECURSIVE ?? old.STRATA_LIBRARY_RECURSIVE) === '1' ? '1' : '0';
  }
  return Object.assign(config, settingsForLocal(env,old,config,userHome));
}

function command(file, args, env = {}) {
  const result = spawnSync(file, args, {encoding:'utf8', timeout:30000, env:{ ...process.env, ...env }});
  if (result.error || result.status !== 0) {
    throw new Error(file + ': ' + (result.error?.message || result.stderr.trim() || 'service command failed'));
  }
  return result.stdout.trim();
}

function write(path, bytes, mode = 0o600) {
  mkdirSync(dirname(path), {recursive:true,mode:0o700});
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, bytes, {mode,flag:'wx'});
  renameSync(tmp, path);
}

export function serviceFile(platform, node, script) {
  if (/[\r\n\0]/.test(node + script)) throw new Error('Invalid path.');
  if (platform === 'darwin') {
    const escape = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!-- ' + marker + ' -->\n' +
      '<plist version="1.0"><dict><key>Label</key><string>' + label + '</string>\n' +
      '<key>ProgramArguments</key><array><string>' + escape(node) + '</string><string>' + escape(script) + '</string></array>\n' +
      '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>15</integer></dict></plist>\n';
  }
  const quote = s => '"' + s.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$','$$$$') + '"';
  return '# ' + marker + '\n[Unit]\nDescription=TapMyAI Bridge\n[Service]\nExecStart=' + quote(node) + ' ' + quote(script) +
    '\nRestart=on-failure\nRestartSec=10s\nUMask=0077\nNoNewPrivileges=true\n[Install]\nWantedBy=default.target\n';
}

function windows(action, node, script) {
  const ps = String.raw`
$ErrorActionPreference = 'Stop'
$name = $env:BRIDGE_TASK
if ($env:BRIDGE_ACTION -eq 'check') {
  $other = if ($name -eq 'TapMyAIBridge') { 'StrataChatBridge' } else { 'TapMyAIBridge' }
  if (Get-ScheduledTask -TaskName $other -TaskPath '\' -ErrorAction SilentlyContinue) {
    throw "Another Bridge task exists ($other). Check the migration guide."
  }
}
$current = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
if ($current -and $current.Description -ne $env:BRIDGE_MARKER) {
  throw "An older or unrelated task exists ($name). Stop and unregister it before migrating."
}
if ($env:BRIDGE_ACTION -eq 'check') { return }
if ($current) {
  Stop-ScheduledTask -InputObject $current
  if ($env:BRIDGE_ACTION -eq 'uninstall') {
    Unregister-ScheduledTask -InputObject $current -Confirm:$false
  }
}
if ($env:BRIDGE_ACTION -ne 'install') { return }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:BRIDGE_NODE -Argument ('"' + $env:BRIDGE_SCRIPT + '"') -WorkingDirectory (Split-Path $env:BRIDGE_SCRIPT)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 20 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $name -Description $env:BRIDGE_MARKER -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $name
`;
  command(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',ps],
    { BRIDGE_ACTION:action, BRIDGE_NODE:node, BRIDGE_SCRIPT:script, BRIDGE_MARKER:marker, BRIDGE_TASK:taskName });
}

function service(action, node) {
  const script = join(dir,'bridge.mjs');
  if (me === 'win32') return windows(action, node, script);
  const mac = me === 'darwin';
  const path = mac ? join(home,'Library','LaunchAgents',label+'.plist') :
    join(process.env.XDG_CONFIG_HOME || join(home,'.config'),'systemd','user',linuxUnit);
  const installed = existsSync(path);
  if (installed && !readFileSync(path,'utf8').includes(marker)) throw new Error('Refusing to replace ' + path);
  const domain = mac ? 'gui/' + process.getuid() : '';
  const manager = (...args) => mac ? command('/bin/launchctl', args) : command('systemctl',['--user',...args]);
  if (action === 'check') {
    if (mac) manager('print',domain);
    else manager('show','--property=Version');
    return;
  }
  if (installed && action !== 'install') {
    if (mac) {
      const active = spawnSync('/bin/launchctl',['print', domain+'/'+label],{stdio:'ignore'}).status === 0;
      if (active) manager('bootout',domain+'/'+label);
    } else if (action === 'uninstall') manager('disable','--now',linuxUnit);
    else manager('stop',linuxUnit);
    if (action === 'uninstall') {
      unlinkSync(path);
      if (!mac) manager('daemon-reload');
    }
  }
  if (action !== 'install') return;
  write(path, serviceFile(me, node, script));
  if (mac) manager('bootstrap',domain,path);
  else {
    manager('daemon-reload');
    manager('enable','--now',linuxUnit);
  }
}

function listening(host, port) {
  return new Promise(done => {
    const socket = createConnection({host,port:+port,timeout:1200});
    function finish(value) { socket.destroy(); done(value); }
    socket.on('connect', () => finish(true)).on('error', () => finish(false)).on('timeout', () => finish(false));
  });
}

export async function health(config) {
  const base = 'http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT;
  // Probe without an API key. Never hand a credential to an unknown listener.
  for (const name of services(config.TAPMYAI_SERVICES)) {
    const url = base + (name === 'strata' ? '' : '/local/' + name);
    const response = await fetch(url+'/bridge/health',{redirect:'error',signal:AbortSignal.timeout(2500)});
    const result = await response.json();
    if (response.status !== 401 || result.code !== (name === 'strata' ? 'bad-key' : 'bad-local-key')) {
      throw new Error('Unexpected reply for ' + name + ': ' + response.status + '. Check the Bridge configuration.');
    }
  }
  return base;
}

function show(config) {
  if (config.TAPMYAI_MODEL_DOWNLOADS) console.log('Remote model downloads enabled for: ' + config.TAPMYAI_MODEL_DOWNLOADS);
  console.log('Bridge: http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT);
  for (const name of services(config.TAPMYAI_SERVICES)) {
    if (name === 'strata') {
      console.log('Strata Base URL: http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT + '/v1');
      console.log('Use the Strata API key.');
    } else {
      console.log(name + ' Base URL: http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT + '/local/' + name + '/v1');
      console.log('Private phone API Key file: ' + join(dir,name+'.key'));
    }
  }
}

const source = ['bridge.mjs','tasks.mjs','local.mjs','pairing.mjs','downloads.mjs','qrcode.mjs','QR-LICENSE','setup.mjs','LICENSE'];

// On an interactive install offer local services even when Strata is absent.
// Explicit TAPMYAI_SERVICES replaces the selection. Adding by menu keeps installed services.
async function selectServices(env, old, installed) {
  if (env.TAPMYAI_SERVICES || !process.stdin.isTTY || !process.stdout.isTTY) return;
  const choices = ['strata', ...Object.keys(defaults)];
  const previous = installed ? services(old.TAPMYAI_SERVICES) : [];
  const rl = createInterface({input:process.stdin,output:process.stdout});
  try {
    console.log('TapMyAI | Select local servers. Existing: ' + (previous.join(', ') || 'none'));
    choices.forEach((n,i) => console.log('  ' + (i+1) + '. ' + n + (defaults[n] ? '  127.0.0.1:' + defaults[n] : '')));
    const selected = (await rl.question('Add numbers separated by commas (Enter: keep current or Strata): ')).trim();
    if (!selected) return;
    const names = selected.split(',').map(x => choices[Number(x.trim()) - 1]);
    if (names.includes(undefined)) throw new Error('Invalid selection.');
    env.TAPMYAI_SERVICES = services([...previous,...names].join(',')).join(',');
    for (const name of new Set(names)) {
      if (name === 'strata') continue;
      const key = 'TAPMYAI_' + name.toUpperCase() + '_PORT';
      const port = (await rl.question(name + ' port [' + (env[key] || old[key] || defaults[name]) + ']: ')).trim();
      if (port) env[key] = port;
    }
  } finally { rl.close(); }
}
async function main() {
  const [requested = 'install', runtime] = process.argv.slice(2);
  const add = requested.startsWith('install-') ? requested.slice(8) : undefined;
  if (add !== undefined && add !== 'strata' && !Object.hasOwn(defaults, add)) throw new Error('Unknown local service.');
  const action = add ? 'install' : requested.startsWith('pair-') ? 'pair' : requested;
  if (!['install','uninstall','pair','status','check','help'].includes(action)) throw new Error('Use install, pair, status, check, uninstall or help.');
  if (action === 'help') { console.log('TapMyAI Bridge | install | pair | pair-ollama | check | status | uninstall'); return; }
  if (!['darwin','linux','win32'].includes(me)) throw new Error('Unsupported platform.');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ required.');
  process.umask(0o077);
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Error('Not a private directory: ' + dir);
  const managed = join(dir,'.managed');
  const installed = existsSync(managed) && readFileSync(managed,'utf8') === marker;
  if (!installed && existsSync(dir)) throw new Error('Existing unmanaged directory. Back it up and move it first: ' + dir);
  if (action === 'uninstall') {
    if (!installed) return console.log('Not installed.');
    service('uninstall',process.execPath);
    if (existsSync(join(dir,'.pair-once'))) unlinkSync(join(dir,'.pair-once'));
    for (const name of [...source, 'node','node.exe']) {
      const path = join(dir,name);
      if (existsSync(path) && path !== process.execPath) unlinkSync(path);
    }
    console.log('Service removed. Configuration, logs and data retained in ' + dir);
    return;
  }
  const old = existsSync(configFile) ? JSON.parse(readFileSync(configFile,'utf8')) : {};
  if (action === 'pair') {
    if (!installed || !existsSync(join(dir,'pairing.mjs'))) throw new Error('Install or update TapMyAI Bridge first.');
    const selected = requested === 'pair' ? undefined : requested.slice(5);
    if (selected === '') throw new Error('Choose a service.');
    return showPairing(old, selected);
  }
  if (action === 'status') {
    if (!installed) throw new Error('Not installed.');
    await health(old);
    show(old);
    return;
  }
  const env = {...process.env};
  if (add) {
    const previous = installed ? services(old.TAPMYAI_SERVICES) : [];
    env.TAPMYAI_SERVICES = [...new Set([...previous,add])].join(',');
  } else if (action === 'install') await selectServices(env,old,installed);
  const host = pickAddress(env.STRATA_BRIDGE_HOST, env.STRATA_BRIDGE_HOST ? '' : tailscaleIP(), networkInterfaces());
  const config = configuration(env, old, host, home);
  const names = services(config.TAPMYAI_SERVICES);
  for (const name of names) {
    if (name === 'strata') continue;
    const port = config['TAPMYAI_' + name.toUpperCase() + '_PORT'];
    if (!await listening('127.0.0.1',port)) console.warn(name + ' is not listening on 127.0.0.1:' + port + ' yet.');
    if (existsSync(join(dir,name+'.key'))) phoneKey(dir,name);
  }
  if (names.includes('strata')) {
    let configured = false;
    try {
      const state = JSON.parse(readFileSync(join(config.STRATA_HOME,'data','state.json'),'utf8'));
      configured = typeof state.serving?.apiKey === 'string' && !!state.serving.apiKey.trim();
    } catch { /* fail without echoing settings */ }
    if (!configured) throw new Error('Start Strata, create an API key and check STRATA_HOME (expected data/state.json).');
    if (!env.STRATA_API_HOST && !old.STRATA_API_HOST && host !== '127.0.0.1' &&
        !await listening('127.0.0.1',config.STRATA_API_PORT) && await listening(host,config.STRATA_API_PORT)) {
      config.STRATA_API_HOST = host;
    }
    if (!await listening(config.STRATA_API_HOST,config.STRATA_API_PORT)) {
      console.warn('Strata API is not listening at ' + config.STRATA_API_HOST + ':' + config.STRATA_API_PORT +
                   ' yet. Enable the API in Strata or check STRATA_API_HOST and STRATA_API_PORT.');
    }
  }
  if (action === 'check') { show(config); return; }
  if (process.getuid?.() === 0) throw new Error('Run as your desktop user, without sudo.');
  for (const name of source) {
    if (!lstatSync(join(here,name)).isFile()) throw new Error('Missing file: ' + name);
    if (name.endsWith('.mjs')) command(process.execPath,['--check',join(here,name)]);
  }
  const binary = me === 'win32' ? 'node.exe' : 'node';
  const node = runtime === '--private-node' ? join(dir,binary) : process.execPath;
  service('check',node);
  if (installed) service('stop',node);
  for (let n = 0; n < 20 && await listening(host,config.STRATA_BRIDGE_PORT); n++) await wait(200);
  if (await listening(host,config.STRATA_BRIDGE_PORT)) throw new Error('Port already in use. Stop the previous Bridge first.');
  mkdirSync(dir,{recursive:true,mode:0o700});
  write(managed,marker);
  if (existsSync(join(dir,'.pair-once'))) unlinkSync(join(dir,'.pair-once'));
  for (const name of names) if (name !== 'strata') phoneKey(dir,name,true);
  if (runtime === '--private-node' && process.execPath !== node) write(node,readFileSync(process.execPath),0o700);
  for (const name of source) write(join(dir,name),readFileSync(join(here,name)));
  write(configFile,JSON.stringify(config,null,2)+'\n');
  service('install',node);
  let failure;
  for (let n = 0; n < 30; n++) {
    try {
      await health(config);
      console.log('TapMyAI Bridge installed for your user. Data: ' + dir);
      show(config);
      if (process.stdout.isTTY) showPairing(config, add);
      else console.log('To scan a code, run the installer with the pair argument in an interactive terminal.');
      return;
    } catch (e) { failure = e; await wait(500); }
  }
  throw new Error('Service registered but check failed: ' + failure.message + '. Check ' + join(dir,'bridge.log'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error('TapMyAI Bridge: ' + e.message); process.exitCode = 1; });
}
