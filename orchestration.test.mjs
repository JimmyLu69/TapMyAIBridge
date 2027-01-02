import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { issuePairing, redeemPairing, deviceID, devices, revoke } from './pairing.mjs';
import { phoneKey } from './local.mjs';
import { visibleAnswer } from './tasks.mjs';
import { pairingArt } from './setup.mjs';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(),'tapmyai-jobs-'));
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:5}));
  return dir;
}

test('pairing is scoped, expires, rotates, and contains no reusable key', t => {
  const dir = temporary(t);
  const config = {STRATA_BRIDGE_HOST:'100.64.0.12',STRATA_BRIDGE_PORT:'47835',TAPMYAI_SERVICES:'ollama,lmstudio'};
  const link = issuePairing(dir,config,'ollama');
  assert.match(link,/^tapmyai:\/\/pair\/100\.64\.0\.12\/47835\/ollama\/[a-zA-Z0-9_-]{32}$/);
  const token = link.split('/').at(-1);
  assert(pairingArt(link).includes('█'));
  assert(!readFileSync(join(dir,'.pair-once'),'utf8').includes(token));
  const claim = (token,services=['ollama'],now=Date.now()) =>
    redeemPairing(dir,config.STRATA_BRIDGE_HOST,47835,{token,services},()=>'secret',Error,now);
  assert.throws(() => claim(token,['lmstudio']));
  assert.throws(() => claim(token,['ollama','ollama']));
  assert.throws(() => claim(token,undefined,Date.now()+180001));
  assert.throws(() => issuePairing(dir,config,'jan'));
  const current = issuePairing(dir,config).split('/').at(-1);
  assert.throws(() => claim(token));
  const [{service,key}] = claim(current).entries;
  assert.equal(service,'ollama');
  assert.notEqual(key,'secret');
  const [device] = devices(dir);
  assert.equal(deviceID(dir,service,key),device.id);
  assert.equal(deviceID(dir,'lmstudio',key),undefined);
  assert.equal(deviceID(dir,service,key,device.expires),undefined);
  assert(!readFileSync(join(dir,'.device-'+device.id),'utf8').includes(key));
  assert.throws(()=>revoke(dir,'../bridge.mjs'));
  assert.throws(() => claim(current));
});

test('workflow only forwards completed answer text', () => {
  assert.equal(visibleAnswer('<think>private</think>result'),'result');
  assert.equal(visibleAnswer('secret</thinking> ok <analysis>unfinished'),'ok');
  assert.equal(visibleAnswer('<think>x<think>y</think>z</think>answer'),'answer');
});

test('isolated pair, shared queue, context, service permits, multi-engine report and cancellation', async t => {
  // Windows keeps a child's current directory locked until the process exits.
  // Node runs after hooks in registration order. Stop the child before removing it.
  const dir = mkdtempSync(join(tmpdir(),'tapmyai-queue-'));
  const servers = [];
  let child;
  t.after(async () => {
    try {
      if (child && child.exitCode === null && !child.signalCode) {
        const done = once(child,'exit',{signal:AbortSignal.timeout(10000)});
        child.kill();
        await done;
      }
    } finally {
      for (const server of servers) { server.close(); server.closeAllConnections(); }
      rmSync(dir,{recursive:true,force:true,maxRetries:5});
    }
  });
  const names = ['ollama','lmstudio','strata'];
  const config = { STRATA_BRIDGE_HOST:'127.0.0.1',STRATA_API_HOST:'127.0.0.1',STRATA_HOME:dir,
    STRATA_LIBRARY_DIR:'',TAPMYAI_SERVICES:names.join(',') };
  const keys = {strata:'strata-test-key'};
  mkdirSync(join(dir,'data'));
  writeFileSync(join(dir,'data','state.json'),JSON.stringify({serving:{apiKey:keys.strata}}));
  for (const name of ['bridge','tasks','local','pairing','downloads','maintenance']) copyFileSync(new URL(name+'.mjs',import.meta.url),join(dir,name+'.mjs'));
  const calls = [];
  for (const name of names) {
    const upstream = name === 'strata' ? keys.strata : 'private-'+name;
    if (name !== 'strata') {
      keys[name] = phoneKey(dir,name,true);
      writeFileSync(join(dir,name+'.upstream-key'),upstream);
    }
    const server = http.createServer(async (req,res) => {
      assert.equal(req.headers.authorization,'Bearer '+upstream);
      if (req.url === '/v1/models') return res.end('{"data":[{"id":"demo"}]}');
      assert.equal(req.url,'/v1/chat/completions');
      let raw = '';
      for await (const c of req) raw += c;
      const payload = JSON.parse(raw);
      calls.push({name,payload});
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write('data: {"choices":[{"delta":{"reasoning_content":"secret"}}]}\n\n');
      if (payload.model === 'hold') return;
      const reason = payload.model === 'limit' ? 'length' : 'stop';
      const answer = {choices:[{delta:{content:'<think>hidden</think>'+name+' answer'},finish_reason:reason}],usage:{completion_tokens:7}};
      res.end('data: '+JSON.stringify(answer)+'\n\ndata: [DONE]\n\n');
    }).listen(0,'127.0.0.1');
    servers.push(server);
    await once(server,'listening');
    config[name==='strata'?'STRATA_API_PORT':'TAPMYAI_'+name.toUpperCase()+'_PORT'] = String(server.address().port);
  }
  let load;
  let turn;
  const control = http.createServer(async (req,res) => {
    if (req.url === '/api/chats/old') return res.end(JSON.stringify({rev:1,session:{id:'old',messages:[],preferences:{mode:'bypass'}}}));
    if (req.url === '/api/workspaces') return res.end('{"workspaces":[]}');
    if (req.url === '/api/chat/stream') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      turn = JSON.parse(raw);
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      return res.end('data: [DONE]\n\n');
    }
    if (req.url === '/api/native/operations' && req.method === 'POST') {
      load = {id:'test-load',kind:'load',state:'running',model:'demo'};
      return res.end(JSON.stringify(load));
    }
    assert.equal(req.url,'/api/native');
    res.end(JSON.stringify({available:true,installed:{models:[{model:'demo',ready:true}]},jobs:load?[load]:[]}));
  }).listen(0,'127.0.0.1');
  servers.push(control);
  await once(control,'listening');
  config.STRATA_PORT = String(control.address().port);
  const port = http.createServer().listen(0,'127.0.0.1');
  await once(port,'listening');
  config.STRATA_BRIDGE_PORT = String(port.address().port);
  await new Promise(resolve => port.close(resolve));
  const base = 'http://127.0.0.1:'+config.STRATA_BRIDGE_PORT;
  child = spawn(process.execPath,['bridge.mjs'],{cwd:dir,env:{...process.env,...config},stdio:'inherit'});
  const call = (name,endpoint,body,extra={}) => fetch(base+(name && name!=='strata'?'/local/'+name:'')+endpoint,{
    signal:AbortSignal.timeout(15000),
    headers:{...(name ? {Authorization:'Bearer '+keys[name]} : {}),...extra}, method:body?'POST':'GET', body:body && JSON.stringify(body)
  });
  for (let i=0;i<100;i++) {
    try { if ((await call('ollama','/bridge/health')).ok) break; } catch {}
    await wait(40);
  }
  const link = issuePairing(dir,config);
  const pairing = {token:link.split('/').at(-1),services:names};
  assert.equal((await call(null,'/bridge/pair',pairing,{Origin:'https://example.org'})).status,403);
  const claims = await Promise.all([1,2].map(()=>call(null,'/bridge/pair',pairing)));
  assert.deepEqual(claims.map(r=>r.status).sort(),[200,403]);
  const sharedKey = keys.strata;
  const first = (await claims.find(r=>r.ok).json()).entries;
  const second = (await (await call(null,'/bridge/pair',{services:names,token:issuePairing(dir,config).split('/').at(-1)})).json()).entries;
  assert.equal(devices(dir).length,2);
  for (const {service,key} of second) {
    assert.notEqual(keys[service],key);
    keys[service]=key;
  }
  const oldAuth = {Authorization:'Bearer '+first[0].key};
  assert.equal((await call('ollama','/bridge/health',null,oldAuth)).status,200);
  assert.equal((await call('lmstudio','/bridge/health',null,oldAuth)).status,401);
  revoke(dir,deviceID(dir,'ollama',first[0].key));
  for (const {service,key} of first)
    assert.equal((await call(service,'/v1/models',null,{Authorization:'Bearer '+key})).status,401);
  writeFileSync(join(dir,'.devices-only'),'1');
  assert.equal((await call('strata','/v1/models',null,{'x-api-key':sharedKey,Authorization:''})).status,401);
  const unsafe = {chatId:'old',mode:'bypass',message:'hello'};
  for (const path of ['mode','stream','command'])
    assert.equal((await call('strata','/bridge/agent/'+path,unsafe)).status,400);
  assert.equal((await call('strata','/bridge/chats',{id:'old',preferences:{mode:'bypass'}})).status,400);
  assert.equal((await call('strata','/bridge/agent/stream',{chatId:'old',message:'/mode bypass'})).status,403);
  assert.equal((await call('strata','/bridge/agent/stream',{chatId:'old',message:'hello'})).status,200);
  assert.equal(turn.mode,'manual');
  assert.equal((await call('strata','/v1/models')).status,200);
  assert.equal((await call('strata','/v1/files')).status,404);
  const task = (name,suffix='',body) => call(name,'/bridge/tasks'+suffix,body);
  const context = {id:randomUUID(),model:'hold',messages:[
    {role:'system',content:'custom'}, {role:'user',content:'private question'},
    {role:'assistant',content:'answer',reasoning:'private'}, {role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,YQ=='}}]}
  ]};
  assert.equal((await task('ollama','/context',{...context,messages:[{role:'tool',content:'invalid'}]})).status,400);
  assert.equal((await task('ollama','/context',{...context,messages:[{role:'user',content:[{type:'image_url',image_url:{url:'http://other'}}]}]})).status,400);
  assert.equal((await (await task('ollama','/context',context)).json()).state,'running');
  for(let i=0;!calls.length && i<80;i++) await wait(20);
  assert.equal(calls[0].payload.messages.length,4);
  assert.equal(calls[0].payload.messages[2].reasoning,undefined);
  const id = randomUUID();
  const steps = names.map(service=>({service,role:'analysis',system:'private instruction',model:'demo'}));
  const input = {id,steps,prompt:'private input',grants:{}};
  const submit = (body=input) => task('ollama','/workflow',body);
  assert.equal((await submit()).status,403);
  for (const name of names.slice(1)) {
    const result = await task(name,'/grant',{id,owner:'ollama'});
    input.grants[name] = (await result.json()).grant;
  }
  assert.equal((await submit({...input,id:randomUUID()})).status,403);
  assert.equal((await submit({...input,steps:Array(9).fill(steps[0])})).status,400);
  const queued = await (await submit()).json();
  assert.equal(queued.state,'queued');
  assert.equal(queued.position,1);
  assert.equal((await call('lmstudio','/api/v1/models/load',{model:'busy'})).status,409);
  assert.equal(calls.length,1);
  await task('ollama','/'+context.id+'/cancel',{});
  const waitFor = async id => {
    const receipt = await (await task('ollama','/'+id+'/receipt')).json();
    const job = await (await task('ollama','/'+id)).json();
    assert.equal(receipt.state,job.state);
    return job;
  };
  const job = await waitFor(id);
  assert.equal(job.state,'done');
  assert.equal(job.tokens,21);
  assert.equal(job.content,'strata answer');
  assert.deepEqual(job.outputs.map(o=>o.service),names);
  assert.deepEqual(calls.slice(1).map(c=>c.name),names);
  assert.match(calls[3].payload.messages[1].content,/ollama answer[\s\S]*lmstudio answer/);
  assert.doesNotMatch(JSON.stringify(calls[3]),/hidden|secret/);
  assert.equal((await submit()).status,200);
  assert.equal((await task('lmstudio','/'+id)).status,404);
  assert.doesNotMatch(readFileSync(join(dir,'task-results-ollama',id+'.json'),'utf8'),/private|secret|hidden|grant/);
  const cut = randomUUID();
  assert.equal((await submit({id:cut,prompt:'test',steps:[{...steps[0],model:'limit'},steps[0]]})).status,200);
  assert.equal((await waitFor(cut)).state,'interrupted');
  assert.equal(calls.length,5);
  assert.equal((await call('strata','/bridge/models/load',{modelId:'demo'})).status,200);
  const after = {id:randomUUID(),prompt:'after',model:'demo'};
  assert.equal((await task('ollama','',after)).status,409);
  assert.equal((await call('lmstudio','/api/v1/models/load',{model:'busy'})).status,409);
  load.state = 'done';
  let status = 409;
  for (let i=0;i<80 && status === 409;i++) {
    await wait(50);
    status = (await task('ollama','',after)).status;
  }
  assert.equal(status,200);
  assert.equal((await waitFor(after.id)).state,'done');
  assert.equal(calls.length,6);
});

test('download success completes without waiting for the server to disconnect or a new progress line', async t => {
  const {downloadModel} = await import('./downloads.mjs');
  const server = http.createServer(async(req,res) => {
    for await (const _ of req) { /* wait for local request */ }
    res.write('{"digest":"a","completed":4,"total":5}\r\n{"status":"succ');
    res.write('ess"}\n');
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const events = [];
  await downloadModel('ollama',server.address().port,'','test',AbortSignal.timeout(1500),p=>events.push(p));
  assert.deepEqual(events,[{received:4,total:5}]);
});

test('optional downloads accept only catalog names, aggregate progress and handle interruption', async t => {
  const { validRegistryID, downloadModel } = await import('./downloads.mjs');
  const { ComputerTasks, ComputerQueue } = await import('./tasks.mjs');
  const { settingsForLocal } = await import('./local.mjs');
  const dir = temporary(t);
  const enabled = {TAPMYAI_SERVICES:'ollama,lmstudio',TAPMYAI_MODEL_DOWNLOADS:'ollama'};
  const settings = settingsForLocal(enabled,{}, {STRATA_BRIDGE_PORT:47835},dir);
  assert.equal(settings.TAPMYAI_MODEL_DOWNLOADS,'ollama');
  const disabled = settingsForLocal({TAPMYAI_MODEL_DOWNLOADS:'off'},settings,{STRATA_BRIDGE_PORT:47835},dir);
  assert.equal(disabled.TAPMYAI_MODEL_DOWNLOADS,undefined);
  assert.equal(settingsForLocal({},disabled,{STRATA_BRIDGE_PORT:47835},dir).TAPMYAI_MODEL_DOWNLOADS,undefined);
  assert.throws(()=>settingsForLocal({...enabled,TAPMYAI_MODEL_DOWNLOADS:'vllm'}, {}, {STRATA_BRIDGE_PORT:47835},dir));
  for (const bad of ['https://other/model','registry.example.org/model','localhost:1234/name','x/../secret',
                     '-option','a/b/c','..','model#rev','a%2Fb','name\\path','test\n']) {
    assert(!validRegistryID('ollama',bad),bad);
    assert(!validRegistryID('lmstudio',bad),bad);
  }
  assert(validRegistryID('ollama','library/example:7b-q4'));
  assert(validRegistryID('lmstudio','provider/model-v1.2'));
  assert(!validRegistryID('vllm','provider/model'));
  let requests = 0;
  const server = http.createServer(async(req,res)=>{
    requests++;
    let raw = '';
    for await (const part of req) raw += part;
    const input = raw ? JSON.parse(raw) : {};
    assert.equal(req.headers.authorization,'Bearer local-token');
    res.writeHead(200,{'Content-Type':'application/json'});
    if (req.url === '/api/pull') {
      assert.deepEqual(Object.keys(input).sort(),['model','stream']);
      res.write('{"status":"pulling","digest":"a","completed":2,"total":5}\n');
      if (input.model === 'wait') return;
      if (input.model === 'cut') { res.end(); return; }
      res.write('{"digest":"b","completed":4,"total":4}\n{"digest":"a",');
      res.end('"completed":5,"total":5}\n{"status":"success"}');
    } else if (req.url === '/api/v1/models/download') {
      if (input.model === 'test/done') return res.end('{"status":"already_downloaded"}');
      res.end('{"status":"downloading","job_id":"job_1","total_size_bytes":55}');
    } else {
      assert.equal(req.url,'/api/v1/models/download/status/job_1');
      res.end('{"job_id":"job_1","status":"completed","downloaded_bytes":55,"total_size_bytes":55}');
    }
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{ server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  let status;
  const run = (service,model) => downloadModel(service,port,'local-token',model,AbortSignal.timeout(10000),p=>{status=p});
  await run('ollama','demo:latest');
  assert.deepEqual(status,{received:9,total:9});
  await assert.rejects(run('ollama','cut'),/Interrupted/);
  await run('lmstudio','test/done');
  await run('lmstudio','test/new');
  assert.equal(status.received,55);
  assert.equal(requests,5);
  const q = new ComputerQueue();
  const store = new ComputerTasks(join(dir,'jobs'),port,Error,'127.0.0.1',q);
  store.open();
  const id = randomUUID();
  assert.throws(()=>store.requestDownload({id,model:'demo',insecure:true},'ollama','local-token'));
  const job = store.requestDownload({id,model:'wait'},'ollama','local-token');
  assert.equal(job.state,'running');
  assert.equal(store.requestDownload({id,model:'wait'},'ollama','local-token'),job);
  assert.throws(()=>store.requestDownload({id:randomUUID(),model:'demo'},'ollama','local-token'));
  store.cancel(id);
  store.remove(id);
  for (let i=0;i<50 && q.transfer;i++) await wait(20);
  assert(!q.transfer);
  assert.equal(store.jobs.size,0);
});

test('desktop CLI lists and revokes only the selected pairing without printing secrets', async t => {
  const {execFileSync} = await import('node:child_process');
  const home = temporary(t);
  const dir = join(home,process.platform === 'win32' ? 'TapMyAIBridge' : '.tapmyai-bridge');
  mkdirSync(dir);
  writeFileSync(join(dir,'.managed'),'TapMyAIBridge managed install v1');
  const run = action => execFileSync(process.execPath,['setup.mjs',action],{
    cwd:new URL('.',import.meta.url),encoding:'utf8',
    env:{...process.env,HOME:home,LOCALAPPDATA:home,USERPROFILE:home}
  });
  const config = {STRATA_BRIDGE_HOST:'127.0.0.1',STRATA_BRIDGE_PORT:'47835',TAPMYAI_SERVICES:'ollama'};
  const pair = () => redeemPairing(dir,'127.0.0.1',47835,{
    token:issuePairing(dir,config).split('/').at(-1),services:['ollama']
  },()=> 'private',Error).entries[0].key;
  const first = pair(), second = pair();
  const id = deviceID(dir,'ollama',first);
  const listing = run('devices');
  assert(listing.includes(id) && !listing.includes(first) && !listing.includes(second));
  run('devices-only');
  assert.equal(readFileSync(join(dir,'.devices-only'),'utf8'),'1');
  run('revoke-'+id);
  assert(!deviceID(dir,'ollama',first));
  assert(deviceID(dir,'ollama',second));
  run('allow-shared');
  assert.throws(()=>readFileSync(join(dir,'.devices-only')),{code:'ENOENT'});
});
