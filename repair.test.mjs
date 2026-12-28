import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,writeFileSync,mkdtempSync,rmSync,mkdirSync,existsSync,copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

test('repair and unattended update reuse only saved settings and protect existing work',t=>{
  const root=mkdtempSync(join(tmpdir(),'Bridge repair ')), win=process.platform==='win32';
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,win?'TapMyAIBridge':'.tapmyai-bridge');
  mkdirSync(dir);
  const source=readFileSync(new URL('./setup.mjs',import.meta.url),'utf8');
  // Keep all file validation, switching and CLI parsing. Replace host integration
  // in this private copy only; never run the real service manager in tests.
  const fixture=source.replace(/function service\(action, node, previous\) \{[\s\S]*?\n\}/,
    "function service(action) { writeFileSync(join(home,'called'),action); return 'old'; }")
    .replace('async function waitForBridge(config) {','async function waitForBridge(config) { return;')
    .replace('function listening(host, port) {','function listening(host, port) { return false;')
    .replace('if (process.getuid?.() === 0)','if (false)');
  assert.ok(!fixture.includes("manager('bootstrap'"));
  for(const name of source.match(/const source = (\[.*\]);/)[1].replaceAll("'","").slice(1,-1).split(',')) {
    copyFileSync(new URL(name,import.meta.url),join(root,name));
  }
  writeFileSync(join(root,'setup.mjs'),fixture);
  writeFileSync(join(root,'diagnostics.mjs'),'export async function diagnose(){ return true }');
  const file=name=>join(dir,name), key='a'.repeat(64);
  writeFileSync(file('.managed'),'TapMyAIBridge managed install v1');
  writeFileSync(file('ollama.key'),key);
  const config={STRATA_BRIDGE_HOST:'127.0.0.1', STRATA_BRIDGE_PORT:'47835', TAPMYAI_SERVICES:'ollama',TAPMYAI_OLLAMA_PORT:'11435'};
  writeFileSync(file('bridge-config.json'),JSON.stringify(config));
  const run=action=>spawnSync(process.execPath,[join(root,'setup.mjs'),action],{encoding:'utf8',
    env:{...process.env,HOME:root,USERPROFILE:root,LOCALAPPDATA:root,STRATA_BRIDGE_HOST:'0.0.0.0',TAPMYAI_SERVICES:'strata',TAPMYAI_MODEL_DOWNLOADS:'ollama'}});
  mkdirSync(file('task-results-ollama'));
  const job=file('task-results-ollama/'+randomUUID()+'.json');
  writeFileSync(job,'{"state":"queued"}');
  assert.match(run('repair').stderr,/busy/);
  assert.equal(existsSync(file('bridge.mjs')),false);
  writeFileSync(job,'{"state":"completed"}');
  for (const action of ['repair','install-silent']) {
    const result=run(action);
    assert.equal(result.status,0,result.stderr);
    assert.equal(readFileSync(join(root,'called'),'utf8'),'install');
    assert.equal(readFileSync(file('ollama.key'),'utf8'),key);
    assert.equal(readFileSync(job,'utf8'),'{"state":"completed"}');
    const saved=JSON.parse(readFileSync(file('bridge-config.json')));
    for (const prop in config) assert.equal(saved[prop],config[prop]);
    assert.equal(saved.TAPMYAI_MODEL_DOWNLOADS,undefined);
    assert.equal(existsSync(file('bridge.mjs')),true);
  }
  writeFileSync(file('bridge.mjs'),"const VERSION = '2.10.0';");
  assert.notEqual(run('repair').status,0);
});
