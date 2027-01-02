import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { updateAction } from './updater.mjs';

test('release ZIP passes real updater extraction, offline CLI smoke and version checks',async t=>{
  const file=new URL('./dist/TapMyAIBridge-windows.zip',import.meta.url);
  if (!existsSync(file)) return t.skip('Run python3 package.py first.');
  const root=mkdtempSync(join(tmpdir(),'release test '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const zip=readFileSync(file);
  const tag_name='v2.2.0', name='TapMyAIBridge-windows.zip';
  const digest='sha256:'+createHash('sha256').update(zip).digest('hex');
  const browser_download_url='https://github.com/JimmyLu69/TapMyAIBridge/releases/download/'+tag_name+'/'+name;
  for (const platform of ['win32','linux','darwin']) {
    const dir=join(root,platform,platform==='win32'?'TapMyAIBridge':'.tapmyai-bridge');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'.managed'),'TapMyAIBridge managed install v1');
    writeFileSync(join(dir,'bridge.mjs'),"const VERSION = '2.0.3';");
    let verified=false;
    await updateAction('update',dir,{platform,
      fetcher:async url=>url===browser_download_url?new Response(zip):Response.json({tag_name,draft:false,prerelease:false,assets:[{name,digest,browser_download_url}]}),
      execute:(node,[script,action])=>{
        assert.equal(action,'install-silent');
        const result=spawnSync(node,[script,'help'],{encoding:'utf8',env:{...process.env,HOME:root,LOCALAPPDATA:root}});
        assert.equal(result.status,0,result.stderr);
        assert.match(result.stdout,/diagnose.*repair.*auto-on/);
        assert.ok(existsSync(join(dirname(script),'Windows-GUI.ps1')));
        verified=true;
      }
    });
    assert.ok(verified);
  }
});
