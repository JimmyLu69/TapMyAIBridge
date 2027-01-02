// The installer runs locally as the signed-in desktop user. No npm packages.
import { spawnSync } from 'node:child_process';
import { realpathSync, existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, renameSync, unlinkSync, lstatSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { rm, readdir } from 'node:fs/promises';
import { isIPv4, createConnection } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

import { createInterface } from 'node:readline/promises';
import { services, defaults, settingsForLocal, phoneKey } from './local.mjs';

import { issuePairing, devices, revoke } from './pairing.mjs';
import { maintain, requireIdle } from './maintenance.mjs';
import { diagnose } from './diagnostics.mjs';
import { updateAction } from './updater.mjs';
import qrcode from './qrcode.mjs';

const locale = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
const say = (en, zh) => /^zh(?:[-_.]|$)/i.test(locale) ? zh : en;

export function pairingArt(link) {
  const qr = qrcode(0,'M');
  qr.addData(link);
  qr.make();
  return qr.createASCII(1,4);
}

// The one-line installer runs in a temporary folder. A follow-up command
// must work after that shell and its temporary runtime have gone away.
export function pairingCommand(platform, node, directory, selection) {
  const win = platform === 'win32';
  const quote = value => "'" + value.replaceAll("'",win ? "''" : "'\"'\"'") + "'";
  const command = selection ? 'pair-' + services(selection).join(',') : 'pair';
  if (!node) {
    const launcher = join(directory,win ? 'Install-Windows.cmd' : 'install.sh');
    return (win ? '& ' : 'sh ') + quote(launcher) + ' ' + quote(command);
  }
  return (win ? '& ' : '') + quote(node) + ' ' + quote(join(directory,'setup.mjs')) + ' ' + quote(command);
}

function showPairing(config, selection, node) {
  if (!process.stdout.isTTY) throw new Error(say('Run pair in a terminal. Pairing codes must not be saved to logs.', '请在交互式终端中运行 pair，避免把配对码写入日志。'));
  const link = issuePairing(dir,config,selection);
  const art = pairingArt(link);
  console.log(say('In TapMyAI, open Connection settings and choose Scan to pair. You can also paste the link below. Keep it private. It works once for 3 minutes.',
    '在 TapMyAI 的「连接设置」中点「扫码配对」，也可以粘贴下方链接。配对码 3 分钟内有效，只能使用一次，请勿分享。'));
  // The half-block renderer uses the foreground for white. Preserve a white
  // quiet zone even on terminals with a light background.
  if (process.stdout.columns && process.stdout.columns < art.indexOf('\n')) {
    console.log(say('Widen this window and run pair again for a QR code, or paste the link below.',
      '窗口较窄，暂时无法显示二维码。请粘贴下方链接，或拉宽窗口后重新运行 pair。'));
  } else if (process.stdout.hasColors?.()) {
    console.log(art.split('\n').map(line => '\x1b[97;40m' + line + '\x1b[0m').join('\n'));
  } else {
    console.log(art);
  }
  console.log(link);
  console.log(say('If the code expires, run this command on this computer for a new one:',
    '配对码过期后，可在这台电脑上运行以下命令重新生成。'));
  console.log(pairingCommand(me,node,node ? dir : here,selection));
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
    if (!tailAddress(explicit) || !local.includes(explicit)) throw new Error(say('Check STRATA_BRIDGE_HOST. It must be this computer’s current Tailscale IPv4 address.',
      '请检查 STRATA_BRIDGE_HOST。这里要填这台电脑当前的 Tailscale IPv4 地址。'));
    return explicit;
  }
  if (tailAddress(cli) && local.includes(cli)) return cli;
  const matches = Object.entries(interfaces).filter(([name]) => /^tailscale/i.test(name))
    .flatMap(([, entries]) => entries.map(e => e.address)).filter(tailAddress);
  if (matches.length === 1) return matches[0];
  throw new Error(say('Connect Tailscale on this computer first. If its address is not detected, set STRATA_BRIDGE_HOST to its Tailscale IPv4 address.',
    '请先在这台电脑上连接 Tailscale。如果仍然找不到地址，请把 STRATA_BRIDGE_HOST 设为这台电脑的 Tailscale IPv4 地址。'));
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
  const previousAPI = tailAddress(old.STRATA_API_HOST) && old.STRATA_API_HOST === old.STRATA_BRIDGE_HOST
    ? host : old.STRATA_API_HOST;
  config.STRATA_API_HOST = env.STRATA_API_HOST || previousAPI || '127.0.0.1';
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
    const phase = env.BRIDGE_ACTION ? 'Windows task ' + env.BRIDGE_ACTION : file;
    throw new Error(phase + ': ' + (result.error?.message || result.stderr?.trim() ||
      'service command failed (exit ' + (result.signal || result.status) + ')'));
  }
  return result.stdout.trim();
}

function write(path, bytes, mode = 0o600) {
  mkdirSync(dirname(path), {recursive:true,mode:0o700});
  const tmp = path + '.' + process.pid + '.tmp';
  writeFileSync(tmp, bytes, {mode,flag:'wx'});
  try { renameSync(tmp, path); }
  catch (error) { rmSync(tmp,{force:true}); throw error; }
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
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$name = $env:BRIDGE_TASK
# A missing task is normal on first install. Do not suppress scheduler errors.
$tasks = @(Get-ScheduledTask -TaskPath '\' -ErrorAction Stop)
if ($env:BRIDGE_ACTION -eq 'check') {
  $other = if ($name -eq 'TapMyAIBridge') { 'StrataChatBridge' } else { 'TapMyAIBridge' }
  if ($tasks | Where-Object TaskName -eq $other) {
    throw "Another Bridge task exists ($other). Check the migration guide."
  }
}
$current = $tasks | Where-Object TaskName -eq $name
if ($current -and $current.Description -ne $env:BRIDGE_MARKER) {
  throw "An older or unrelated task exists ($name). Stop and unregister it before migrating."
}
if ($env:BRIDGE_ACTION -eq 'check') {
  if ($current) { $current.Actions[0].Execute }
  exit 0
}
if ($current) {
  Stop-ScheduledTask -InputObject $current
  if ($env:BRIDGE_ACTION -eq 'uninstall') {
    Unregister-ScheduledTask -InputObject $current -Confirm:$false
  }
}
if ($env:BRIDGE_ACTION -ne 'install') { exit 0 }
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $env:BRIDGE_NODE -Argument ('"' + $env:BRIDGE_SCRIPT + '"') -WorkingDirectory (Split-Path $env:BRIDGE_SCRIPT)
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 20 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $name -Description $env:BRIDGE_MARKER -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $name
`;
  return command(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',ps],
    { BRIDGE_ACTION:action, BRIDGE_NODE:node, BRIDGE_SCRIPT:script, BRIDGE_MARKER:marker, BRIDGE_TASK:taskName });
}

function service(action, node, previous) {
  const script = join(dir,'bridge.mjs');
  if (me === 'win32') {
    if (action === 'restore') return windows('install', previous, script);
    return windows(action, node, script);
  }
  const mac = me === 'darwin';
  const path = mac ? join(home,'Library','LaunchAgents',label+'.plist') :
    join(process.env.XDG_CONFIG_HOME || join(home,'.config'),'systemd','user',linuxUnit);
  const installed = existsSync(path);
  if (installed && !readFileSync(path,'utf8').includes(marker)) throw new Error(say('Unmanaged service file. Check ', '服务文件并非由 Bridge 创建，请先核对 ') + path);
  const domain = mac ? 'gui/' + process.getuid() : '';
  const manager = (...args) => mac ? command('/bin/launchctl', args) : command('systemctl',['--user',...args]);
  if (action === 'check') {
    if (mac) manager('print',domain);
    else manager('show','--property=Version');
    return installed ? readFileSync(path) : null;
  }
  if (installed && (action === 'stop' || action === 'uninstall')) {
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
  if (action !== 'install' && action !== 'restore') return;
  write(path, action === 'restore' ? previous : serviceFile(me, node, script));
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
  await Promise.all(services(config.TAPMYAI_SERVICES).map(async name => {
    const url = base + (name === 'strata' ? '' : '/local/' + name);
    const response = await fetch(url+'/bridge/health',{redirect:'error',signal:AbortSignal.timeout(2500)});
    const result = await response.json();
    if (response.status !== 401 || result.code !== (name === 'strata' ? 'bad-key' : 'bad-local-key')) {
      throw new Error('Unexpected reply for ' + name + ': ' + response.status + '. Check the Bridge configuration.');
    }
  }));
  return base;
}

export async function checkRunningBridge(config, interfaces = networkInterfaces()) {
  const {STRATA_BRIDGE_HOST: host, STRATA_BRIDGE_PORT: port} = config;
  if (!host || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) {
    throw new Error(say('Run install again to repair the Bridge address.', 'Bridge 地址不完整，请重新运行 install。'));
  }
  pickAddress(host,'',interfaces);
  try { await health(config); }
  catch {
    throw new Error(say('Bridge is not responding. Check Tailscale and run install again if needed.',
      'Bridge 没有响应。请检查 Tailscale 连接，必要时重新运行 install。'));
  }
}

function show(config, preview = false) {
  if (preview) console.log(say('Configuration preview. No changes were made. Run status to check an installed Bridge.',
    '本次仅检查配置，未做任何更改。要确认已安装的 Bridge 是否在运行，请使用 status。'));
  if (config.TAPMYAI_MODEL_DOWNLOADS) console.log(say('Remote model downloads enabled for: ', '允许从手机发起模型下载的服务有 ') + config.TAPMYAI_MODEL_DOWNLOADS);
  console.log('Bridge: http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT);
  for (const name of services(config.TAPMYAI_SERVICES)) {
    if (name === 'strata') {
      console.log('Strata Base URL: http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT + '/v1');
      if (!preview) console.log(say('Use the API key from Strata.', '请填写 Strata 的 API Key。'));
    } else {
      console.log(name + ' Base URL: http://' + config.STRATA_BRIDGE_HOST + ':' + config.STRATA_BRIDGE_PORT + '/local/' + name + '/v1');
      if (!preview) console.log(say('For manual setup, use the key inside this private file: ', '手动连接时，请填写这个文件里的密钥，不要填文件路径。文件位于 ') + join(dir,name+'.key'));
    }
  }
}

const source = ['schedule.mjs','maintenance.mjs','diagnostics.mjs','updater.mjs','bridge.mjs','tasks.mjs','local.mjs','pairing.mjs','downloads.mjs','qrcode.mjs','QR-LICENSE','setup.mjs','LICENSE'];

// Windows can still list a delete-pending directory after rm returns.
export async function removeStage(stage, remove = rm, list = readdir) {
  const parent = dirname(stage);
  const entry = basename(stage);
  for (let attempt = 0; ; attempt++) {
    try {
      await remove(stage, {force:true, recursive:true});
    } catch (error) {
      if (!['EBUSY','ENOTEMPTY','EPERM','EACCES','ENOENT'].includes(error.code)) throw error;
    }
    if (!(await list(parent)).includes(entry)) return;
    if (attempt >= 6) throw new Error('Staging directory still present');
    await wait(25 * 2 ** attempt);
  }
}

// Move rejected files off their live paths before restoring backups. On
// Windows an unlink can leave the old name occupied by an open handle.
async function rollbackMove(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 6 || !['EBUSY','EPERM','EACCES'].includes(error.code)) throw error;
      await wait(25 * 2 ** attempt);
    }
  }
}

// Keep the old installation running until every new file is ready on the same
// volume. Only the installer-owned code and configuration take part in the
// swap. User keys, task records, backups and logs never enter the staging area.
export async function activateInstallation(directory, files, operations) {
  const stage = mkdtempSync(join(directory,'.update-'));
  const moved = [];
  let stopped = false, started = false, keepRecovery = false;
  try {
    mkdirSync(join(stage,'old'),{mode:0o700});
    for (const {name, from, text, mode = 0o600} of files) {
      const incoming = join(stage,name);
      const current = join(directory,name);
      if (existsSync(current) && !lstatSync(current).isFile()) throw new Error('Expected a regular file: ' + name);
      if (from) copyFileSync(from,incoming);
      else writeFileSync(incoming,text,{flag:'wx',mode});
      chmodSync(incoming,mode);
    }
    if (operations.stop) {
      await operations.stop();
      stopped = true;
    }
    await operations.ready();
    for (const {name} of files) {
      const path = join(directory,name);
      const backup = existsSync(path) ? join(stage,'old',name) : null;
      if (backup) renameSync(path,backup);
      const change = {path,backup,installed:false};
      moved.push(change);
      renameSync(join(stage,name),path);
      change.installed = true;
    }
    started = true; // registration can throw after writing only part of a service definition
    await operations.start();
    await operations.verify();
  } catch (cause) {
    const issues = [];
    if (started) {
      try { await operations.cancel(); } catch (error) { issues.push(error.message); }
    }
    for (const {path,backup,installed} of moved.reverse()) {
      try {
        if (installed) await rollbackMove(path,join(stage,basename(path)));
        if (backup) await rollbackMove(backup,path);
        else if ((await readdir(directory)).includes(basename(path))) {
          throw new Error('Rollback left an unexpected file: ' + basename(path));
        }
      } catch (error) { issues.push(error.message); }
    }
    if (stopped && !issues.length) {
      try { await operations.restore(); } catch (error) { issues.push(error.message); }
    }
    if (issues.length) {
      keepRecovery = true;
      throw new Error(cause.message + say(' Automatic recovery failed. Check ', ' 自动恢复未完成。请先检查 ') +
        stage + say(' before retrying. ', '，再重试。') + issues.join(' '));
    }
    if (stopped) throw new Error(cause.message + say(' Restored the previous Bridge installation.', ' 已恢复到之前的 Bridge 版本。'));
    throw cause;
  } finally {
    if (!keepRecovery) {
      try { await removeStage(stage); }
      catch { console.warn(say('Cleanup needed: ', '请手动清理临时目录 ') + stage); }
    }
  }
}

async function waitForBridge(config) {
  let failure;
  const deadline = Date.now() + 15000;
  do {
    try { return await health(config); }
    catch (error) { failure = error; await wait(500); }
  } while (Date.now() < deadline);
  throw new Error(say('Bridge did not respond. Check ', 'Bridge 没有响应，请查看 ') + join(dir,'bridge.log') + '. ' + failure.message);
}

export function selectedServices(input, choices) {
  const names = input.split(/[,，]/).map(x => /^\d+$/.test(x.trim()) ? choices[Number(x.trim()) - 1] : undefined);
  return names.includes(undefined) ? null : [...new Set(names)];
}

export function previousServices(config) {
  // An interrupted first install can leave a managed directory and keys but
  // no configuration. Only a real pre-multiservice config implies Strata.
  return config && Object.keys(config).length ? services(config.TAPMYAI_SERVICES) : [];
}

// On an interactive install offer local services even when Strata is absent.
// Explicit TAPMYAI_SERVICES replaces the selection. Adding by menu keeps installed services.
async function selectServices(env, old) {
  if (env.TAPMYAI_SERVICES || !process.stdin.isTTY || !process.stdout.isTTY) return;
  const choices = ['strata', ...Object.keys(defaults)];
  const previous = previousServices(old);
  const rl = createInterface({input:process.stdin,output:process.stdout});
  try {
    console.log(say('Choose the model services running on this computer.', '请选择在这台电脑上运行的模型服务。'));
    if (previous.length) console.log(say('Already configured: ', '已经配置的服务有 ') + previous.join(', '));
    choices.forEach((n,i) => console.log('  ' + (i+1) + '. ' + n + (defaults[n] ? '  127.0.0.1:' + defaults[n] : '')));
    const submit = previous.length ? say('press Enter to keep your current services', '直接回车保留当前服务') : say('press Enter for Strata', '直接回车选择 Strata');
    let names;
    do {
      const selected = (await rl.question(say('Enter numbers separated by commas, or ', '输入服务编号，多个编号用逗号分隔。') + submit + ' > ')).trim();
      if (!selected) return;
      names = selectedServices(selected, choices);
      if (!names) console.warn(say('Choose numbers from the list, separated by commas.', '请输入列表中的编号，多个编号用逗号分隔。'));
    } while (!names);
    env.TAPMYAI_SERVICES = services([...previous,...names].join(',')).join(',');
    for (const name of names) {
      if (name === 'strata') continue;
      const key = 'TAPMYAI_' + name.toUpperCase() + '_PORT';
      for (;;) {
        const port = (await rl.question(name + say(' port [', ' 端口 [') + (env[key] || old[key] || defaults[name]) + '] > ')).trim();
        if (!port) break;
        if (/^\d{1,5}$/.test(port) && +port >= 1 && +port <= 65535) { env[key] = port; break; }
        console.warn(say('Enter a port from 1 to 65535.', '端口应为 1 到 65535 之间的整数。'));
      }
    }
  } finally { rl.close(); }
}
async function main() {
  const [requested = 'install', runtime] = process.argv.slice(2);
  const silent = requested === 'install-silent';
  const add = !silent && requested.startsWith('install-') ? requested.slice(8) : undefined;
  if (add !== undefined && add !== 'strata' && !Object.hasOwn(defaults, add)) throw new Error('Unknown local service.');
  const action = (add || silent) ? 'install' : requested.startsWith('pair-') ? 'pair' : requested;
  const removing = /^revoke-([a-f0-9]{16})$/.exec(requested);
  if (!removing && !['devices','devices-only','allow-shared','install','uninstall','pair','status','check','help','diagnose','repair','update','auto-on','auto-off'].includes(action)) throw new Error('Use install, pair, status, check, uninstall or help.');
  if (action === 'help') {
    console.log('TapMyAI Bridge | devices | revoke-ID | devices-only | allow-shared | install | pair | pair-ollama | check | status | diagnose | repair | update | auto-on | auto-off | uninstall');
    console.log(say('Use check to verify settings without installing. Use pair to get a new code. Uninstall keeps your data and keys.',
      'check 只检查配置，不会安装服务。pair 生成新的配对码。uninstall 卸载服务，保留数据和密钥。'));
    return;
  }
  if (!['darwin','linux','win32'].includes(me)) throw new Error('Unsupported platform.');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22+ required.');
  process.umask(0o077);
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Error('Not a private directory: ' + dir);
  const managed = join(dir,'.managed');
  const installed = existsSync(managed) && lstatSync(managed).isFile() && readFileSync(managed,'utf8') === marker;
  if (!installed && existsSync(dir)) throw new Error('Existing unmanaged directory. Back it up and move it first: ' + dir);
  if (action === 'devices-only' || action === 'allow-shared') {
    if (!installed) throw Error('Bridge is not installed.');
    const flag = join(dir,'.devices-only');
    if (action === 'devices-only') {
      if (!devices(dir).some(row => row.expires > Date.now())) throw Error('Pair a device first.');
      if (!existsSync(flag)) writeFileSync(flag,'1',{flag:'wx',mode:0o600});
    } else rmSync(flag,{force:true});
    return console.log(action);
  }
  if (action === 'devices' || removing) {
    if (!installed) throw Error('Bridge is not installed.');
    if (removing) {
      revoke(dir,removing[1]);
      return console.log(say('Device removed.', '已移除设备。'));
    }
    const rows = devices(dir);
    if (!rows.length) console.log(say('No individual pairings.', '没有独立配对记录。'));
    for (const row of rows) console.log(row.id, new Date(row.created).toLocaleString(),
      say('expires','到期'),new Date(row.expires).toLocaleString(),row.services.join(','));
    return;
  }
  if (action === 'uninstall') {
    if (!installed) return console.log(say('Bridge is not installed.', '还没有安装 Bridge。'));
    return maintain(dir,async () => {
      await updateAction('auto-off',dir);
      service('uninstall',process.execPath);
      if (existsSync(join(dir,'.pair-once'))) unlinkSync(join(dir,'.pair-once'));
      for (const name of [...source, 'node','node.exe']) {
        const path = join(dir,name);
        if (existsSync(path) && path !== process.execPath) unlinkSync(path);
      }
      console.log(say('Bridge removed. Your settings, keys, logs and data remain in ', '已移除 Bridge 服务。配置、密钥、日志和数据仍保留在 ') + dir);
    });
  }
  let old = {};
  if (existsSync(configFile)) {
    try {
      if (!lstatSync(configFile).isFile()) throw new Error();
      old = JSON.parse(readFileSync(configFile,'utf8'));
      if (!old || typeof old !== 'object' || Array.isArray(old)) throw new Error();
    } catch {
      throw new Error(say('Could not read the Bridge settings. Check ', '无法读取 Bridge 配置，请检查 ') + configFile);
    }
  }
  const repair = action === 'repair';
  if ((repair || silent || action === 'install') && installed && existsSync(join(dir,'bridge.mjs'))) {
    const versionAt = folder => readFileSync(join(folder,'bridge.mjs'),'utf8')
      .match(/^const VERSION = '(\d+\.\d+\.\d+)';/m)?.[1];
    const current = versionAt(dir), incoming = versionAt(here);
    if (current && incoming && current.localeCompare(incoming,'en',{numeric:true}) > 0)
      throw Error(say('This installer is older than the installed Bridge. Use the latest package.',
        '此安装包早于已安装版本，请使用最新安装包。'));
  }
  if (action === 'auto-off') return updateAction(action,dir);
  if (repair || silent || ['diagnose','auto-on','update'].includes(action)) {
    if (!installed || !old.STRATA_BRIDGE_HOST || !old.STRATA_BRIDGE_PORT)
      throw Error(say('No configured installation. Run install first.', '没有可用配置，请先安装 Bridge。'));
    if (action === 'diagnose') {
      if (!await diagnose(old)) process.exitCode = 1;
      return;
    }
    if (['auto-on','update'].includes(action)) {
      if (!existsSync(join(dir,'updater.mjs')))
        throw Error(say('Install Bridge 2.1 or newer first.', '请先安装 Bridge 2.1 或更高版本。'));
      if (action === 'update') requireIdle(dir);
      return updateAction(action,dir);
    }
  }
  if (action === 'pair' || action === 'status') {
    if (!installed || !existsSync(join(dir,'bridge.mjs')) || !existsSync(configFile) ||
        (action === 'pair' && !existsSync(join(dir,'pairing.mjs')))) {
      throw new Error(say('Install or update TapMyAI Bridge first.', '请先安装或更新 TapMyAI Bridge。'));
    }
    await checkRunningBridge(old);
    if (action === 'status') { show(old); return; }
    const selected = requested === 'pair' ? undefined : requested.slice(5);
    if (selected !== undefined && (!selected || services(selected).some(n => !services(old.TAPMYAI_SERVICES).includes(n)))) {
      throw new Error(say('Choose an installed service for pairing.', '请选择已安装的服务进行配对。'));
    }
    const existing = join(dir,me === 'win32' ? 'node.exe' : 'node');
    const persistentNode = runtime !== '--private-node' ? process.execPath : existsSync(existing) ? existing : null;
    return showPairing(old, selected, persistentNode);
  }
  // A scheduled update must never inherit API routing, storage or download
  // permissions from the shell that happens to start it.
  const env = repair || silent ? {STRATA_BRIDGE_HOST:old.STRATA_BRIDGE_HOST} : {...process.env};
  if (repair && tailAddress(env.STRATA_BRIDGE_HOST) &&
      !Object.values(networkInterfaces()).flat().some(i=>i.address===env.STRATA_BRIDGE_HOST))
    delete env.STRATA_BRIDGE_HOST;
  if (add) {
    const previous = previousServices(old);
    env.TAPMYAI_SERVICES = [...new Set([...previous,add])].join(',');
  } else if (action === 'install' && !silent) await selectServices(env,old);
  const host = pickAddress(env.STRATA_BRIDGE_HOST, env.STRATA_BRIDGE_HOST ? '' : tailscaleIP(), networkInterfaces());
  const config = configuration(env, old, host, home);
  const names = services(config.TAPMYAI_SERVICES);
  for (const name of names) {
    if (name === 'strata') continue;
    const port = config['TAPMYAI_' + name.toUpperCase() + '_PORT'];
    if (!await listening('127.0.0.1',port)) console.warn(name + say(' is not responding. Start the model server or check its port at ', ' 尚未响应。请启动模型服务，或核对端口 ') + '127.0.0.1:' + port);
    if (existsSync(join(dir,name+'.key'))) phoneKey(dir,name);
    else if (silent || repair) throw Error(say('Missing phone key. Restore your backup or reinstall and pair again.',
      '手机连接密钥缺失，请从备份恢复，或重新安装并配对。'));
  }
  if (names.includes('strata')) {
    let configured = false;
    try {
      const state = JSON.parse(readFileSync(join(config.STRATA_HOME,'data','state.json'),'utf8'));
      configured = typeof state.serving?.apiKey === 'string' && !!state.serving.apiKey.trim();
    } catch { /* fail without echoing settings */ }
    if (!configured) throw new Error(say('Start Strata and create an API key. Check STRATA_HOME if data/state.json is missing. To use a different service, select it when installing.',
      '请打开 Strata 并创建 API Key。找不到 data/state.json 时请检查 STRATA_HOME。如果你使用其他模型服务，请在安装时选择对应的服务。'));
    if (!env.STRATA_API_HOST && !old.STRATA_API_HOST && host !== '127.0.0.1' &&
        !await listening('127.0.0.1',config.STRATA_API_PORT) && await listening(host,config.STRATA_API_PORT)) {
      config.STRATA_API_HOST = host;
    }
    if (!await listening(config.STRATA_API_HOST,config.STRATA_API_PORT)) {
      console.warn('Strata API is not listening at ' + config.STRATA_API_HOST + ':' + config.STRATA_API_PORT +
                   ' yet. Enable the API in Strata or check STRATA_API_HOST and STRATA_API_PORT.');
    }
  }
  if (action === 'check') { show(config,true); return; }
  if (process.getuid?.() === 0) throw new Error(say('Run as your desktop user, without sudo.', '请用当前登录的普通用户运行安装程序，无需 sudo。'));
  for (const name of source) {
    if (!lstatSync(join(here,name)).isFile()) throw new Error('Missing file: ' + name);
    if (name.endsWith('.mjs')) command(process.execPath,['--check',join(here,name)]);
  }
  const binary = me === 'win32' ? 'node.exe' : 'node';
  const node = runtime === '--private-node' ? join(dir,binary) : process.execPath;
  const previous = service('check',node);
  if (previous && !installed) throw new Error('An existing service has no managed installation. Check its data directory.');
  const samePort = previous && old.STRATA_BRIDGE_HOST === host && Number(old.STRATA_BRIDGE_PORT) === Number(config.STRATA_BRIDGE_PORT);
  const occupied = () => listening(host,config.STRATA_BRIDGE_PORT);
  const conflict = () => new Error('Port ' + config.STRATA_BRIDGE_PORT + ' is in use. Check STRATA_BRIDGE_PORT.');
  if (!samePort && await occupied()) throw conflict();
  mkdirSync(dir,{recursive:true,mode:0o700});
  await maintain(dir, async () => {
    if (silent && !existsSync(join(dir,'bridge.mjs'))) throw Error('Update cancelled: installation removed.');
    if (installed && existsSync(configFile) &&
        JSON.stringify(JSON.parse(readFileSync(configFile,'utf8'))) !== JSON.stringify(old))
      throw Error('Settings changed during setup. Retry.');
    if (!installed) write(managed,marker);
    for (const name of names) if (name !== 'strata') phoneKey(dir,name,true);
    const files = source.map(name => ({name,from:join(here,name)}));
    if (runtime === '--private-node' && process.execPath !== node) files.push({name:binary,from:process.execPath,mode:0o700});
    files.push({name:'bridge-config.json', text:JSON.stringify(config,null,2)+'\n'});
    await activateInstallation(dir,files,{
      stop: previous ? () => service('stop',node) : null,
      async ready() {
        for (let n = 0; n < 20 && await occupied(); n++) await wait(200);
        if (await occupied()) throw conflict();
        rmSync(join(dir,'.pair-once'),{force:true});
      },
      start: () => service('install',node),
      verify: () => waitForBridge(config),
      cancel: () => service(previous ? 'stop' : 'uninstall',node),
      async restore() {
        service('restore',node,previous);
        if (old.STRATA_BRIDGE_HOST && old.STRATA_BRIDGE_PORT) {
          pickAddress(old.STRATA_BRIDGE_HOST,'',networkInterfaces());
          await waitForBridge(old);
        }
      },
    });
  });
  if (silent || repair) {
    console.log(say('Bridge is running. Settings and keys retained.', 'Bridge 已运行，已保留配置和密钥。'));
    if (repair && !await diagnose(config)) process.exitCode = 4;
    return;
  }
  console.log(say('Bridge is running. Its data is stored in ', 'Bridge 已启动。数据保存在 ') + dir);
  show(config);
  if (process.stdout.isTTY) {
    try { showPairing(config, add, node); return; }
    catch { console.warn(say('Bridge is running, but the pairing code could not be displayed.', 'Bridge 已启动，但配对码未能显示。')); }
  }
  console.log(say('To get a pairing code, run this command in a terminal on this computer.',
    '要生成配对码，请在这台电脑的终端里运行以下命令。'));
  console.log(pairingCommand(me,node,dir,add));
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error('TapMyAI Bridge: ' + e.message); process.exitCode = e.code === 'BRIDGE_BUSY' ? 3 : 1; });
}
