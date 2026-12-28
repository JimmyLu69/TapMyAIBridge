import { scheduleUnix } from './schedule.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';

const repo = 'JimmyLu69/TapMyAIBridge';
const archive = 'TapMyAIBridge-windows.zip';
const limit = 8 * 1024 * 1024;

function version(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/.test(value))
    throw new Error('Invalid Bridge version.');
  return value.split('.').reduce((total, part) => total * 100000000n + BigInt(part), 0n);
}

function installed(dir) {
  return version(readFileSync(join(dir,'bridge.mjs'),'utf8').match(/^const VERSION = ['"]([^'"]+)['"];/m)?.[1]);
}

async function download(fetcher, url) {
  const response = await fetcher(url, {signal:AbortSignal.timeout(60000), headers:{'User-Agent':'TapMyAIBridge'}});
  if (!response.ok || !response.body || (response.url && !response.url.startsWith('https://')))
    throw new Error('GitHub download failed (' + response.status + ').');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Download too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Only accept package.py's flat, deflated ZIP format. Never pass archive paths
// to a general extractor or recreate attributes, links or directory entries.
function extract(zip, dir) {
  const end = zip.length - 22;
  const invalid = () => { throw new Error('Invalid Windows Bridge archive.'); };
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50 || zip.readUInt16LE(end+20)) invalid();
  const count = zip.readUInt16LE(end+10);
  let central = zip.readUInt32LE(end+16), local = 0, remaining = limit;
  const start = central;
  const required = new Set(['bridge.mjs','setup.mjs','updater.mjs']);
  if (count > 64 || central + zip.readUInt32LE(end+12) !== end) invalid();
  for (let i = 0; i < count; i++) {
    if (central+46 > end || local+30 > start ||
        zip.readUInt32LE(central) !== 0x02014b50 || zip.readUInt32LE(local) !== 0x04034b50 ||
        zip.readUInt32LE(central+42) !== local || zip.readUInt16LE(central+40) !== 0o100644 ||
        zip.readUInt32LE(local+6) !== 8 << 16 || zip.readUInt16LE(local+28) ||
        zip.readUInt32LE(central+30) ||
        !zip.subarray(local+6,local+28).equals(zip.subarray(central+8,central+30))) invalid();
    const length = zip.readUInt16LE(local+26);
    const name = zip.subarray(local+30,local+30+length);
    const file = /^TapMyAIBridge\/([a-z][a-z0-9-]*\.mjs|LICENSE|QR-LICENSE|README\.md|logo\.svg|Install-Windows\.cmd|Windows-GUI\.(?:ps1|cmd))$/.exec(name.toString('latin1'))?.[1];
    if (!file || /^(con|prn|aux|nul|com\d|lpt\d)\./i.test(file) ||
        !name.equals(zip.subarray(central+46,central+46+length))) invalid();
    required.delete(file);
    const checksum = zip.readUInt32LE(local+14);
    const size = zip.readUInt32LE(local+22);
    const offset = local+30+length;
    local = offset + zip.readUInt32LE(local+18);
    central += 46+length;
    if (!size || size > remaining || local > start) invalid();
    const data = zlib.inflateRawSync(zip.subarray(offset,local),{maxOutputLength:size});
    if (data.length !== size || zlib.crc32(data) !== checksum) invalid();
    remaining -= size;
    writeFileSync(join(dir,file),data,{flag:'wx'});
  }
  if (required.size || central !== end || local !== start) invalid();
}

const schedule = String.raw`
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'TapMyAIBridge-Update-' + $user.User.Value
$marker = 'TapMyAIBridge daily update ' + $user.User.Value
$current = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $name
if ($current -and $current.Description -ne $marker) { throw 'Unmanaged update task.' }
if ($env:BRIDGE_MODE -eq 'auto-off') {
  if ($current) { Unregister-ScheduledTask -InputObject $current -Confirm:$false }
  return
}
$action = New-ScheduledTaskAction -Execute $env:BRIDGE_NODE -Argument ('"' + $env:BRIDGE_SETUP + '" update') -WorkingDirectory $env:BRIDGE_DIR
$trigger = New-ScheduledTaskTrigger -Daily -At '12:00'
$principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskPath '\' -TaskName $name -Description $marker -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
`;

function run(exe,args,env) {
  const result = spawnSync(exe,args,{windowsHide:true,stdio:['ignore','inherit','inherit'],env});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Bridge update command failed.');
}

export async function updateAction(action,dir,{platform=process.platform,fetcher=fetch,execute=run}={}) {
  if (!['win32','darwin','linux'].includes(platform)) throw Error('Unsupported platform.');
  if (!['update','auto-on','auto-off'].includes(action)) throw new Error('Unknown update action.');
  const identities = platform === 'win32' ? {TapMyAIBridge:'TapMyAIBridge',StrataChatBridge:'StrataChatBridge'} :
    {'.tapmyai-bridge':'TapMyAIBridge','.stratachat-bridge':'StrataChatBridge'};
  const name = identities[basename(dir)];
  if (action !== 'auto-off') {
    if (!['TapMyAIBridge','StrataChatBridge'].includes(name) ||
        readFileSync(join(dir,'.managed'),'utf8') !== name+' managed install v1')
      throw new Error('Managed Bridge installation required.');
    if (process.argv.includes('--private-node')) throw new Error('Install a persistent Node.js runtime first.');
  }
  if (action !== 'update') {
    if (platform !== 'win32') scheduleUnix(action,dir,platform,execute);
    else execute(join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',schedule],
      {...process.env,BRIDGE_MODE:action,BRIDGE_NODE:process.execPath,BRIDGE_DIR:dir,BRIDGE_SETUP:join(dir,'setup.mjs')});
    console.log('Daily Bridge updates '+(action === 'auto-on' ? 'enabled.' : 'disabled.'));
    return;
  }
  if (!zlib.crc32) throw Error('Update requires Node.js 22.2 or later.');
  const lock = join(dir,'.update-lock');
  mkdirSync(lock);
  try {
    const current = installed(dir);
    const release = JSON.parse(await download(fetcher,'https://api.github.com/repos/'+repo+'/releases/latest'));
    if (release.draft !== false || release.prerelease !== false || !release.tag_name?.startsWith('v'))
      throw new Error('Expected a stable Bridge release.');
    const target = version(release.tag_name.slice(1));
    if (target <= current) return console.log('No newer Bridge release.');
    const assets = release.assets.filter(item => item.name === archive);
    const url = 'https://github.com/'+repo+'/releases/download/'+release.tag_name+'/'+archive;
    if (assets.length !== 1 || assets[0].browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(assets[0].digest))
      throw new Error('Missing verified Windows release asset.');
    const zip = await download(fetcher,url);
    if ('sha256:'+createHash('sha256').update(zip).digest('hex') !== assets[0].digest)
      throw new Error('Windows release digest mismatch.');
    const stage = mkdtempSync(join(lock,'stage-'));
    extract(zip,stage);
    if (installed(stage) !== target || installed(dir) !== current) throw new Error('Bridge version mismatch.');
    // setup owns busy checks, activation, health verification and rollback.
    execute(process.execPath,[join(stage,'setup.mjs'),'install-silent']);
  } finally {
    rmSync(lock,{recursive:true,force:true});
  }
}
