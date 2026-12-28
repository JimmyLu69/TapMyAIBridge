import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { activity, maintain, hasPendingWork } from './maintenance.mjs';

function directory(t) {
  const root=mkdtempSync(join(tmpdir(),'Bridge idle test '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

test('maintenance excludes concurrent setup and mutating requests in both directions',async t=>{
  const dir=directory(t),reserve=activity(dir,{});
  const a=reserve(),b=reserve();
  a();
  await assert.rejects(maintain(dir,()=>assert.fail()),/busy/);
  b();
  await maintain(dir,async()=>{
    assert.equal(reserve(),null);
    await assert.rejects(maintain(dir,()=>assert.fail()),/maintenance/);
  });
  await assert.rejects(maintain(dir,async()=>{throw Error('failed');}),/failed/);
  assert.equal(existsSync(join(dir,'.maintenance')),false);
  reserve()();
});

test('background operations stay protected after their HTTP response',async t=>{
  const dir=directory(t), scheduler={busy:true},reserve=activity(dir,scheduler);
  reserve()();
  assert.equal(hasPendingWork(dir),true);
  scheduler.busy=false;
  await delay(650);
  assert.equal(hasPendingWork(dir),false);
});

test('running and queued on-disk jobs block legacy upgrade without reading unrelated data',async t=>{
  const dir=directory(t);
  for (const sub of ['task-results','task-results-openai']) {
    const root=join(dir,sub);mkdirSync(root);
    const file=join(root,randomUUID()+'.json');
    for (const state of ['running','queued','completed','failed','interrupted']) {
      writeFileSync(file,JSON.stringify({state}));
      assert.equal(hasPendingWork(dir),['running','queued'].includes(state));
    }
    writeFileSync(file,'{');
    await assert.rejects(maintain(dir,()=>assert.fail()),SyntaxError);
    rmSync(file);
  }
});
