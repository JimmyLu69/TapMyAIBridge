import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scheduleUnix } from './schedule.mjs';

for (const platform of ['darwin','linux']) test(platform+' opt-in and removal only affect owned user jobs',t=>{
  const home=mkdtempSync(join(tmpdir(),'user & path ')), config=join(home,'.config');
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const calls=[],dir=join(home,'.tapmyai-bridge');
  const change=action=>scheduleUnix(action,dir,platform,(...args)=>calls.push(args),
    {home, config, uid:501,node:'/A & B/100%/$node'});
  change('auto-off');
  assert.equal(calls.length,0);
  change('auto-on');
  const mac=platform==='darwin';
  const folder=mac?join(home,'Library','LaunchAgents'):join(config,'systemd','user');
  const files=readdirSync(folder).map(n=>join(folder,n));
  assert.equal(files.length,mac?1:2);
  const content=files.map(f=>readFileSync(f,'utf8')).join('\n');
  assert.match(content,mac?/A &amp; B/:/100%%\/\$\$node/);
  if(mac && process.platform==='darwin') assert.equal(spawnSync('/usr/bin/plutil',['-lint',files[0]]).status,0);
  change('auto-off');
  assert.deepEqual(readdirSync(folder),[]);
  writeFileSync(files[0],'private job');
  assert.throws(()=>change('auto-on'),/Unmanaged/);
  assert.throws(()=>change('auto-off'),/Unmanaged/);
  assert.equal(readFileSync(files[0],'utf8'),'private job');
});
