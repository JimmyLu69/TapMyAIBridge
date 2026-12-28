import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { defaults, phoneKey, services } from './local.mjs';
import { configuration } from './setup.mjs';

test('select services explicitly, retain settings and reject ambiguous or invalid ports', () => {
  assert.deepEqual(services(),['strata']);
  assert.throws(() => services('ollama,unknown'));
  const parse = (env, old={}) => configuration(env,old,'127.0.0.1',tmpdir());
  for (const port of ['0','65536','abc','47835']) {
    assert.throws(() => parse({TAPMYAI_SERVICES:'llamacpp',TAPMYAI_LLAMACPP_PORT:port}));
  }
  assert.throws(() => parse({TAPMYAI_SERVICES:'llamacpp,mlx'}));
  const config = parse({TAPMYAI_SERVICES:'ollama, lmstudio,mlx,llamacpp',TAPMYAI_MLX_PORT:'8123'});
  assert.deepEqual(parse({},config),config);
  assert.equal(config.TAPMYAI_OLLAMA_PORT,'11434');
  assert.equal(config.TAPMYAI_LMSTUDIO_PORT,'1234');
  assert.equal(config.TAPMYAI_MLX_PORT,'8123');
});

test('standalone preflight succeeds without Strata or exposing secrets', t => {
  const root = mkdtempSync(join(tmpdir(),'TapMyAI local '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const env = {...process.env, HOME:root, USERPROFILE:root, LOCALAPPDATA:root, STRATA_HOME:root,
    STRATA_BRIDGE_HOST:'127.0.0.1',STRATA_LIBRARY_DIR:'',TAPMYAI_SERVICES:'ollama,lmstudio'};
  const r = spawnSync(process.execPath,['setup.mjs','check'],{cwd:new URL('.',import.meta.url),env,encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  assert.match(r.stdout,/local\/ollama\/v1/);
  assert.match(r.stdout,/local\/lmstudio\/v1/);
  assert.doesNotMatch(r.stdout,/[a-f0-9]{64}/);
});

test('isolated local providers: SSE, model lifecycle, jobs, authorization, documents and stats', async t => {
  const root = mkdtempSync(join(tmpdir(),'TapMyAI providers '));
  const seen = [], servers = [];
  let worker;
  t.after(async () => {
    if (worker && worker.exitCode == null && !worker.signalCode) {
      const done = once(worker,'exit');
      worker.kill();
      await done;
    }
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    rmSync(root,{recursive:true,force:true});
  });
  const names = Object.keys(defaults);
  const config = { TAPMYAI_SERVICES:names.join(','), STRATA_BRIDGE_HOST:'127.0.0.1', STRATA_HOME:root };
  const folder = join(root,'public');
  mkdirSync(folder);
  writeFileSync(join(folder,'notes.txt'),'test');
  config.TAPMYAI_OLLAMA_LIBRARY_DIR = folder;
  const keys = {};
  for (const name of names) {
    const server = createServer(async (req,res) => {
      let raw='';
      for await (const chunk of req) raw+=chunk;
      seen.push({name,url:req.url,auth:req.headers.authorization,body:raw && JSON.parse(raw)});
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.write('data: {"choices":[{"delta":{"reasoning_content":"plan"}}]}\n\n');
        await wait(10);
        res.end('data: '+JSON.stringify({choices:[{delta:{content:name},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(200,{'content-type':'application/json'});
        res.end(JSON.stringify({data:[{id:name}],success:true}));
      }
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    servers.push(server);
    config['TAPMYAI_'+name.toUpperCase()+'_PORT'] = String(server.address().port);
    keys[name] = phoneKey(root,name,true);
    assert.equal(phoneKey(root,name,true), keys[name]);
  }
  writeFileSync(join(root,'lmstudio.upstream-key'),'fixture-upstream\n');
  const temp = createServer().listen(0,'127.0.0.1');
  await once(temp,'listening');
  config.STRATA_BRIDGE_PORT=String(temp.address().port);
  await new Promise(r=>temp.close(r));
  for (const file of ['bridge.mjs','tasks.mjs','local.mjs','pairing.mjs','downloads.mjs','maintenance.mjs']) copyFileSync(new URL(file,import.meta.url),join(root,file));
  writeFileSync(join(root,'bridge-config.json'),JSON.stringify(config));
  config.TAPMYAI_MODEL_DOWNLOADS = '';
  const base = 'http://127.0.0.1:'+config.STRATA_BRIDGE_PORT;
  const request = (name,path,body,key=keys[name]) => fetch(base+(name?'/local/'+name:'')+path,{
    headers:{Authorization:'Bearer '+key},method:body?'POST':'GET',body:body && JSON.stringify(body)
  });
  worker = spawn(process.execPath,['bridge.mjs'],{cwd:root, env:{...process.env,...config},stdio:'inherit'});
  for(let i=0; i<100; i++) {
    try { if ((await request('ollama','/bridge/health')).ok) break; } catch {}
    await wait(40);
  }
  for (const name of names) {
    const wrong = keys[name==='ollama'?'lmstudio':'ollama'];
    assert.equal((await request(name,'/v1/models',undefined,wrong)).status,401);
    assert.equal((await request(name,'/bridge/machine',undefined,wrong)).status,401);
    const status = await (await request(name,'/bridge/status')).json();
    assert.equal(status.provider,name);
    assert.equal(status.modelReachable,true);
    const list = await (await request(name,'/v1/models')).json();
    assert.equal(list.data[0].id,name);
    const stream = await request(name,'/v1/chat/completions',{stream:true,model:name,messages:[]});
    assert.equal(stream.headers.get('content-type'),'text/event-stream');
    assert.match(await stream.text(),new RegExp('reasoning_content[\\s\\S]*'+name+'[\\s\\S]*DONE'));
    assert.equal((await request(name,'/v1/embeddings',{model:name,input:['sample']})).status,200);
    assert.equal((await request(name,'/bridge/chats')).status,404);
    assert.equal((await request(name,'/bridge/agent/stream',{})).status,404);
    const id = randomUUID();
    const job = await (await request(name,'/bridge/tasks',{id,model:name,prompt:'sample'})).json();
    assert.equal(job.id,id);
    let done;
    for(let j=0;j<80;j++) {
      done = await (await request(name,'/bridge/tasks/'+id)).json();
      if (done.state==='done') break;
      await wait(30);
    }
    assert.equal(done.content,name);
    assert.equal(done.reasoning,'plan');
    assert.equal((await (await request(name,'/bridge/tasks/'+id+'/receipt')).json()).state,'done');
    const note = '/bridge/tasks/'+id+'/receipt';
    const {token} = await (await request(name,note+'-ticket',{})).json();
    const headers = {Authorization:'TapMyAIReceipt '+token};
    const other = name === 'ollama' ? 'lmstudio' : 'ollama';
    assert.equal((await fetch(base+'/local/'+other+note,{headers})).status,401);
    const proof = await (await fetch(base+'/local/'+name+note,{headers})).json();
    assert.equal(proof.id,id);
    assert.deepEqual(Object.keys(proof).sort(),['id','seconds','state','tokens']);
    assert.equal((await request(name==='ollama'?'lmstudio':'ollama','/bridge/tasks/'+id)).status,404);
    assert(!readFileSync(join(root,'task-results-'+name,id+'.json'),'utf8').includes(keys[name]));
  }
  assert.equal((await request('ollama','/bridge/tasks/download',{id:randomUUID(),model:'demo'})).status,403);
  assert.equal((await request('ollama','/api/pull',{model:'demo'})).status,404);
  for (const [name,path,body] of [
    ['ollama','/api/tags'], ['ollama','/api/ps'], ['ollama','/api/generate',{model:'a',prompt:'',keep_alive:'5m'}],
    ['lmstudio','/api/v1/models'], ['lmstudio','/api/v1/models/load',{model:'a'}], ['lmstudio','/api/v1/models/unload',{instance_id:'b'}],
    ['llamacpp','/models'],['llamacpp','/models/load',{model:'c'}], ['llamacpp','/models/unload',{model:'c'}],
    ['omlx','/v1/models/status'], ['omlx','/v1/models/demo/load',{}],['omlx','/v1/models/demo/unload',{}]
  ]) assert.equal((await request(name,path,body)).status,200,path);
  assert.equal((await request('','/bridge/health',undefined,keys.ollama)).status,404);
  assert.equal((await request('ollama','/api/generate',{model:'test',prompt:'arbitrary'})).status,400);
  assert.equal((await request('vllm','/api/v1/models/load',{model:'test'})).status,404);
  assert.equal((await request('ollama','/api/pull',{})).status,404);
  const lib = await (await request('ollama','/bridge/library')).json();
  assert.equal(lib.files.length,1);
  const path = '/bridge/library/'+lib.files[0].id;
  assert.equal((await request('lmstudio',path)).status,404);
  assert.equal(await (await request('ollama',path)).text(),'test');
  assert.equal((await request('omlx','/bridge/machine')).status,200);
  for (const row of seen) assert.equal(row.auth,row.name==='lmstudio'?'Bearer fixture-upstream':undefined);
});
