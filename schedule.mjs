// A separate user job can safely restart Bridge without killing its own updater.
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';

const marker='TapMyAI Bridge daily update v1';
const label='io.github.jimmylu69.tapmyai-bridge-update';
const unit='tapmyai-bridge-update';
const xml=value=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const quote=value=>'"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$','$$$$')+'"';

export function scheduleUnix(action,dir,platform,exec,{home=homedir(),config=process.env.XDG_CONFIG_HOME || join(home,'.config'),uid=process.getuid?.(),node=process.execPath}={}) {
  if (!['auto-on','auto-off'].includes(action) || !['linux','darwin'].includes(platform) || !uid) throw Error('Run as your desktop user.');
  const mac=platform==='darwin', enable=action==='auto-on', domain='gui/'+uid;
  const script=join(dir,'setup.mjs');
  if (/[\r\n\0]/.test(script+node)) throw Error('Invalid installation path.');
  const base=mac ? join(home,'Library','LaunchAgents') : join(config,'systemd','user');
  const files=mac ? [[label+'.plist',`<?xml version="1.0" encoding="UTF-8"?>
<!-- ${marker} -->
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(script)}</string><string>update</string></array>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>12</integer><key>Minute</key><integer>0</integer></dict>
</dict></plist>`]] : [[unit+'.service',`# ${marker}
[Unit]
Description=TapMyAI Bridge update
[Service]
Type=oneshot
ExecStart=${quote(node)} ${quote(script)} update
UMask=0077
NoNewPrivileges=true
TimeoutStartSec=10min`],[unit+'.timer',`# ${marker}
[Unit]
Description=Daily TapMyAI Bridge update
[Timer]
OnCalendar=*-*-* 12:00:00
Persistent=true
[Install]
WantedBy=timers.target`]];
  const installed=files.filter(([name])=>{
    const path=join(base,name);
    if (!existsSync(path)) return false;
    if (!lstatSync(path).isFile() || !readFileSync(path,'utf8').includes(marker)) throw Error('Unmanaged updater: '+name);
    return true;
  });
  if (!enable && !installed.length) return;
  const ctl=(...args)=>exec('systemctl',['--user',...args]);
  if (mac && installed.length) {
    try { exec('/bin/launchctl',['bootout',domain+'/'+label]); }
    catch (err) {
      // A previous logout or a manual unload may already have removed the job.
      let loaded=true;
      try { exec('/bin/launchctl',['print',domain+'/'+label]); } catch { loaded=false; }
      if (loaded) throw err;
    }
  }
  if (!enable) {
    if (!mac && installed.some(([name])=>name.endsWith('.timer'))) ctl('disable','--now',unit+'.timer');
    for (const [name] of installed) unlinkSync(join(base,name));
    if (!mac) ctl('daemon-reload');
    return;
  }
  mkdirSync(dirname(join(base,files[0][0])),{recursive:true,mode:0o700});
  for (const [name,body] of files) {
    const path=join(base,name),temp=path+'.'+process.pid+'.tmp';
    writeFileSync(temp,body+'\n',{flag:'wx',mode:0o600});
    renameSync(temp,path);
  }
  if (mac) exec('/bin/launchctl',['bootstrap',domain,join(base,files[0][0])]);
  else { ctl('daemon-reload'); ctl('enable','--now',unit+'.timer'); }
}
