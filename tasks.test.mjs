import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { parseGPU, collect, ComputerTasks } from './tasks.mjs';

test('cancel then delete without waiting for the model to finish', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'strata-cancel-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const store = new ComputerTasks(dir, 1, Error);
  store.open();
  const id = randomUUID();
  store.submit({ id, model:'local', prompt:'demo' }, 'fixture');
  store.cancel(id);
  store.remove(id);
  for (let i = 0; store.active && i < 20; i++) await wait(10);
  assert.equal(store.active, null);
  const reopened = new ComputerTasks(dir, 1, Error);
  reopened.open();
  assert.equal(reopened.jobs.size, 0);
});

test('GPU counters, unavailable readings and interrupted SSE', async () => {
  assert.deepEqual(parseGPU("RTX, 48, 256, 4096, 65, [N/A]")[0],
    { name: 'RTX', usage: 48, used: 256, total: 4096, temperature: 65, power: null });
  await assert.rejects(collect(new Response('data: {"choices":[]}\n\n'), () => {}), /interrupted/);
  let text;
  await collect(Response.json({choices:[{message:{content:'full'}}]}), x => text = x);
  assert.equal(text, 'full');
});

test('typed reasoning stays separate across split UTF-8 and CRLF, multi-line JSON and a final unterminated DONE', async () => {
  const data = Buffer.from(': comment\r\ndata: {"choices":[\r\ndata: {"delta":{"content":[' +
    '{"type":"analysis","text":"private"},{"type":"text","text":"答"},' +
    '{"type":"thinking","thinking":"-note"},"!"]}}]}\r\n\r\n' +
    'data: {"choices":[{"delta":{"content":{"text":"tail"}}}]}\rdata: [DONE]');
  for (const stride of [1,2,5,17,2048]) {
    const body = new ReadableStream({start(controller) {
      for (let i=0; i<data.length; i+=stride) controller.enqueue(data.subarray(i,i+stride));
      controller.close();
    }});
    let content = '', hidden = '';
    await collect(new Response(body), (answer, reasoning) => { content += answer; hidden += reasoning; });
    assert.equal(content,'答!tail');
    assert.equal(hidden,'private-note');
  }
  await assert.rejects(collect(new Response('data: {"choices":[{"delta":{"content":"partial"}}]}'), () => {}), /interrupted/);
});

test('A DONE line finishes a task even if the server keeps the connection open', async () => {
  let expired = false, timer;
  const stream = new ReadableStream({start(controller) {
    controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"final"}}]}\ndata: [DONE]\n'));
    timer = setTimeout(() => { expired = true; controller.close(); },300);
  }});
  let answer = '';
  try { await collect(new Response(stream), text => { answer += text; }); }
  finally { clearTimeout(timer); }
  assert.equal(answer,'final');
  assert.equal(expired,false);
});

test('A final JSON event stops immediately and a length limit is not a complete answer', async () => {
  for (const prefix of ['data: ','']) {
    let expired = false, timer;
    const part = {content:[{type:'reasoning_text',reasoning_text:'note'},{type:'text',text:'part'}]};
    const final = {message:part,done:true,done_reason:'length',eval_count:9};
    const stream = new ReadableStream({start(controller) {
      controller.enqueue(Buffer.from(prefix+JSON.stringify(final)+'\n'));
      timer = setTimeout(() => { expired = true; controller.close(); },400);
    }});
    const output = [];
    try { await collect(new Response(stream), (...row) => output.push(row)); }
    finally { clearTimeout(timer); }
    assert.equal(expired,false);
    assert.deepEqual(output,[['part','note',9,'length']]);
  }
  await assert.rejects(collect(Response.json({response:'cut short',done:false}), () => {}), /interrupted/);
  const output = [];
  await collect(new Response('data: {"delta":{"content":"A"}}\n\ndata: {"done":true}\n\n'),
    text => output.push(text));
  assert.deepEqual(output,['A','']);
});

test('Tasks keep the same answer and optional reasoning fields as direct chat', async () => {
  for (const key of ['reasoning_content','reasoning','thinking','analysis','reasoning_text']) {
    const rows = [
      {message:{role:'assistant',[key]:'details',content:'A'},done:false},
      {message:{content:'B'},done:true}
    ];
    let answer = '', details = '';
    await collect(new Response(rows.map(x => JSON.stringify(x)).join('\n')+'\n',
      {headers:{'content-type':'application/x-ndjson'}}),
      (text,other) => { answer += text; details += other; });
    assert.equal(answer,'AB');
    assert.equal(details,'details');
  }
  const event = {choices:[{delta:{reasoning_content:'note',analysis:'note',content:[{type:'analysis',text:'note'},{type:'text',text:'answer'}]}}]};
  const output = [];
  await collect(new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n'),
    (answer,details) => output.push([answer,details]));
  assert.deepEqual(output,[['answer','note']]);
  await assert.rejects(collect(new Response('{"response":"partial","done":false}\n'), () => {}),/interrupted/);
});

test('isolated bridge: auth, disconnect, deduplication, restart, queue, cancellation and cleanup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'strata-fixture-'));
  let requests = 0, worker, chatList = {chats:[]};
  let rev = 5, editWhileChecking = false, removed = 0;
  let forwardedBudget, savedBudget;
  let lookup = 'ok', deletion = {removed:true}, writes = 0, writeResult;
  const local = http.createServer(async (req,res) => {
    let raw = '';
    for await (const part of req) raw += part;
    if (req.url === '/api/chat/stream') {
      forwardedBudget = JSON.parse(raw).thinkingBudget;
      res.writeHead(200, {'Content-Type':'application/x-ndjson'});
      return res.end('{}\n');
    }
    if (req.url === '/api/workspaces') return res.end(JSON.stringify({workspaces:[]}));
    if (req.url === '/api/chats') return res.end(JSON.stringify(chatList));
    if (req.url === '/api/agent/chat/forget') return res.end('{}');
    if (req.url === '/api/chats/s_fixture' && req.method === 'PUT') {
      savedBudget = JSON.parse(raw).preferences?.thinkingBudget;
      writes++;
      return res.end(JSON.stringify(writeResult ?? {rev:rev+1}));
    }
    if (req.url === '/api/chats/s_missing' || (lookup === 'unavailable' && req.url === '/api/chats/s_fixture')) {
      res.writeHead(404);
      return res.end('Not found');
    }
    if (lookup === 'wrong' && req.url === '/api/chats/s_fixture')
      return res.end(JSON.stringify({rev,session:{id:'s_other',messages:[]}}));
    if (lookup === 'truncated' && req.url === '/api/chats/s_fixture')
      return res.end(JSON.stringify({rev,session:{id:'s_fixture'}}));
    if (lookup === 'duplicate' && req.url === '/api/chats/s_fixture')
      return res.end(JSON.stringify({rev,session:{id:'s_fixture',messages:[
        {id:'same',role:'user',content:'a'}, {id:'same',role:'assistant',content:'b'}
      ]}}));
    if (req.url === '/api/chat/active') {
      if (editWhileChecking) rev++;
      return res.end('{}');
    }
    if (req.url === '/api/chats/s_fixture') {
      if (req.method === 'GET') return res.end(JSON.stringify({rev,session:{id:'s_fixture',messages:[]}}));
      assert.equal(req.method,'DELETE');
      assert.equal(req.headers['x-strata-base-rev'],String(rev));
      removed++;
      return res.end(JSON.stringify(deletion));
    }
    assert.equal(req.headers.authorization, 'Bearer fixture');
    assert.equal(req.url, '/v1/chat/completions');
    requests++;
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    res.write('data: {"choices":[{"delta":{"reasoning_content":"过程"}}]}\n\n');
    if (JSON.parse(raw).model === 'stall') return;
    await wait(180);
    const bytes = Buffer.from('data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}\r\n\r\ndata: {"choices":[],"usage":{"completion_tokens":3}}\n\ndata: [DONE]\n\n');
    const cut = bytes.indexOf('你') + 1;
    res.write(bytes.subarray(0,cut));
    await wait(10);
    res.end(bytes.subarray(cut));
  });
  async function stop() {
    if (worker?.exitCode === null && !worker.signalCode) {
      const done = once(worker,'exit');
      worker.kill();
      await done;
    }
  }
  t.after(async () => {
    await stop();
    local.closeAllConnections();
    local.close();
    rmSync(dir, { recursive:true, force:true });
  });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  const socket = http.createServer().listen(0, '127.0.0.1');
  await once(socket,'listening');
  const port = socket.address().port;
  socket.close();
  mkdirSync(join(dir, 'data'));
  const library = join(dir, 'published');
  mkdirSync(library);
  mkdirSync(join(library,'notes'));
  writeFileSync(join(library,'notes','scan.png'), 'fixture-image');
  if (process.platform !== 'win32') symlinkSync(dir, join(library, 'external'));
  writeFileSync(join(library, '共享.md'), '资料');
  writeFileSync(join(library, '.hidden.txt'), 'hidden');
  writeFileSync(join(dir, 'private.txt'), 'private');
  linkSync(join(dir, 'private.txt'), join(library, 'linked.txt'));
  if (process.platform !== 'win32') symlinkSync(join(dir, 'private.txt'), join(library, 'symlink.txt'));
  writeFileSync(join(dir, 'data', 'state.json'), JSON.stringify({ serving:{ apiKey:'fixture' } }));
  for (const file of ['bridge.mjs','tasks.mjs','local.mjs','pairing.mjs','downloads.mjs','maintenance.mjs']) copyFileSync(new URL(file,import.meta.url), join(dir,file));
  const path = 'http://127.0.0.1:' + port + '/bridge/';
  async function call(suffix, method = 'GET', body) {
    const res = await fetch(path + suffix, { method, body: body && JSON.stringify(body),
      headers: { Authorization:'Bearer fixture', Connection:'close' } });
    assert.equal(res.status, 200);
    return res.json();
  }
  async function start(directory = '', nested = '0') {
    worker = spawn(process.execPath, ['bridge.mjs'], { cwd:dir, env: { ...process.env,
      STRATA_HOME:dir, STRATA_PORT:String(local.address().port), STRATA_LIBRARY_DIR:directory, STRATA_LIBRARY_RECURSIVE:nested, STRATA_BRIDGE_PORT:String(port), STRATA_BRIDGE_HOST:'127.0.0.1', STRATA_API_HOST:'127.0.0.1', STRATA_API_PORT:String(local.address().port) } });
    for (let i=0;i<80;i++) {
      try { if ((await fetch(path + 'machine')).status === 401) return; } catch {}
      await wait(40);
    }
    assert.fail('Bridge did not start');
  }
  await start();
  const {instanceID, maxThinkingBudget} = await call('chats');
  assert.equal(maxThinkingBudget, 1048576);
  assert.match(instanceID,/^[0-9a-f]{64}$/);
  const auth = {Authorization:'Bearer fixture'};
  const wrong = await fetch(path+'chats/s_fixture',{method:'DELETE',headers:{...auth,'X-TapMyAI-Instance':'different'}});
  assert.equal(wrong.status,409);
  assert.equal((await wrong.json()).code,'wrong-computer');
  const removeChat = async revision => fetch(path+'chats/s_fixture',{method:'DELETE',headers:{
    ...auth,'X-TapMyAI-Instance':instanceID,...(revision==null?{}:{'X-TapMyAI-Chat-Revision':String(revision)})}});
  assert.equal((await removeChat()).status,428);
  assert.equal((await removeChat(2)).status,409);
  editWhileChecking = true;
  assert.equal((await removeChat(5)).status,409);
  assert.equal(removed,0);
  editWhileChecking = false;
  assert.equal((await removeChat(6)).status,200);
  assert.equal(removed,1);
  const readMissing = () => fetch(path+'chats/s_missing',{headers:auth});
  for (chatList of [{chats:[]},{chats:[{id:'s_missing',rev:1}]},
                    {chats:[{id:'s_fixture',rev}],damaged:['s_missing']},
                    {chats:[{id:'s_fixture',rev}],newer:['s_missing']}]) {
    const missing = await readMissing();
    assert.equal(missing.status,502);
    assert.equal((await missing.json()).code,'chat-unverified');
  }
  chatList = {chats:[{id:'s_fixture',rev}]};
  lookup = 'unavailable';
  assert.equal((await readMissing()).status,502);
  assert.equal((await removeChat(rev)).status,409);
  assert.equal(removed,1);
  lookup = 'wrong';
  assert.equal((await readMissing()).status,502);
  assert.equal((await fetch(path+'chats/s_fixture',{headers:auth})).status,502);
  const updateChat = () => fetch(path+'chats/s_fixture',{method:'PUT',headers:{
    ...auth,'X-TapMyAI-Instance':instanceID,'Content-Type':'application/json'
  },body:JSON.stringify({create:true,title:'Changed'})});
  for (lookup of ['unavailable','wrong','truncated','duplicate']) {
    assert.equal((await updateChat()).status,502,lookup);
    assert.equal(writes,0);
    if (lookup !== 'unavailable') assert.equal((await removeChat(rev)).status,502);
  }
  lookup = 'ok';
  for (writeResult of [{},{rev:-1},{rev},{rev:rev+1,id:'s_other'},{rev:rev+1,conflict:true}]) {
    const response = await updateChat();
    assert.equal(response.status,502,JSON.stringify(writeResult));
    assert.equal((await response.json()).code,'chat-unverified');
  }
  writeResult = {rev:rev+1,id:'s_fixture'};
  const written = await updateChat();
  assert.equal(written.status,200);
  assert.equal((await written.json()).rev,rev+1);
  for (const n of [0, 128, 2048, 5000, 32768, 524288, 1048576, -1, 1048577, 1.5, true, null, '2048']) {
    const valid = Number.isInteger(n) && n >= 0 && n <= 1048576;
    const headers = {...auth, 'X-TapMyAI-Instance':instanceID, 'Content-Type':'application/json'};
    const save = await fetch(path+'chats/s_fixture', {method:'PUT',headers,
      body:JSON.stringify({preferences:{thinkingBudget:n}})});
    assert.equal(save.status,valid ? 200 : 400, String(n));
    if (valid) {
      assert.equal(savedBudget,n);
      assert.equal((await save.json()).preferences.thinkingBudget,n);
    }
    const agent = await fetch(path+'agent/stream',{method:'POST',headers,
      body:JSON.stringify({sessionId:'s_fixture',message:'test',thinkingBudget:n})});
    assert.equal(agent.status,valid ? 200 : 400,await agent.text());
    if (valid) assert.equal(forwardedBudget,n);
  }
  const folder = join(dir,'chat-images','s_fixture');
  const pictureID = randomUUID();
  const picture = join(folder,pictureID+'.png');
  const archive = join(dir,'chat-backups','images');
  mkdirSync(folder,{recursive:true});
  writeFileSync(join(folder,'index.json'),JSON.stringify([{id:pictureID,ext:'png'}]));
  writeFileSync(picture,'local picture');
  for (deletion of [{},{removed:false},{removed:true,id:'s_other'}]) {
    const response = await removeChat(rev);
    assert.equal(response.status,502);
    assert.equal((await response.json()).code,'delete-unverified');
    assert.equal(readFileSync(picture,'utf8'),'local picture');
  }
  assert.equal(removed,4);
  deletion = {removed:true};
  writeFileSync(archive,'blocked archive');
  assert.equal((await removeChat(rev)).status,200);
  assert.equal(readFileSync(picture,'utf8'),'local picture');
  rmSync(archive);
  assert.equal((await removeChat(rev)).status,200);
  assert.equal(readFileSync(join(archive,pictureID+'.png'),'utf8'),'local picture');
  assert.throws(() => readFileSync(picture),{code:'ENOENT'});
  const missing = await readMissing();
  assert.equal(missing.status,404);
  assert.equal((await missing.json()).code,'no-chat');
  assert.equal((await fetch(path+'chats/s_fixture',{headers:auth})).status,200);
  for (chatList of [{}, {chats:null}, {chats:[{id:'s_a'}]}, {chats:[{id:'s_a',rev:-1}]},
                    {chats:[],newer:[null]}, {chats:[],damaged:{}}]) {
    const invalid = await fetch(path+'chats',{headers:auth});
    assert.equal(invalid.status,502);
    assert.equal((await invalid.json()).code,'bad-chat-list');
  }
  chatList = {chats:[]};
  assert.deepEqual(await call('library'), {enabled:false,files:[]});
  const input = { id:randomUUID(), prompt:'unique input string', model:'chat' };
  const job = 'tasks/' + input.id;
  assert.equal((await call('tasks','POST',input)).receipt,true);
  const note = call(job+'/receipt');
  await call('tasks','POST',input);
  const downloaded = await note;
  assert.deepEqual(Object.keys(downloaded).sort(), ['id','seconds','state','tokens']);
  assert.equal(downloaded.id,input.id);
  assert.equal(downloaded.state,'done');
  assert.equal(downloaded.tokens,3);
  assert.equal((await call(job)).receiptTicket,true);
  const mint = job + '/receipt-ticket';
  assert.equal((await fetch(path + mint, {method:'POST'})).status,401);
  const issued = await call(mint,'POST');
  assert.match(issued.token,/^[a-zA-Z0-9_-]{43}$/);
  const ticketHeaders = {Authorization:'TapMyAIReceipt ' + issued.token};
  const readWithTicket = (suffix, method='GET') => fetch(path+suffix, {headers:ticketHeaders,method});
  assert.equal((await readWithTicket(job)).status,401);
  assert.equal((await readWithTicket(job+'/cancel','POST')).status,401);
  assert.equal((await readWithTicket('tasks/'+randomUUID()+'/receipt')).status,401);
  assert.equal((await readWithTicket(mint,'POST')).status,401);
  const accepted = await Promise.all([readWithTicket(job+'/receipt'),readWithTicket(job+'/receipt')]);
  assert.deepEqual(accepted.map(r=>r.status).sort(),[200,401]);
  assert.deepEqual(await accepted.find(r=>r.ok).json(),downloaded);
  assert.equal((await readWithTicket(job+'/receipt')).status,401);
  const result = await call(job);
  assert.equal(result.state,'done');
  assert.equal(requests,1);
  assert.equal(result.content,'你好');
  assert.equal(result.reasoning,'过程');
  assert.equal(result.tokens,3);
  const file = readFileSync(join(dir, 'task-results', input.id+'.json'),'utf8');
  assert(!file.includes(input.prompt) && !file.includes('fixture') && !file.includes(issued.token));
  const a = randomUUID(), b = randomUUID();
  await call('tasks','POST',{ ...input, id:a, model:'stall' });
  const watch = 'tasks/'+a+'/receipt';
  assert.equal((await fetch(path+watch)).status, 401);
  const abandoned = await fetch(path+watch,{headers:{Authorization:'Bearer fixture'}});
  await abandoned.body.cancel();
  assert.equal((await call('tasks/'+a)).state, 'running');
  assert.equal((await call('tasks','POST',{...input,id:b})).state,'queued');
  assert.equal((await call('machine')).running,2);
  const unload = await fetch(path+'models/unload', { method:'POST', body:'{}', headers:{Authorization:'Bearer fixture'} });
  assert.equal(unload.status,409);
  assert.equal((await unload.json()).code,'busy');
  assert.equal((await call('tasks/'+b+'/cancel','POST')).state, 'cancelled');
  assert.equal((await call('tasks/'+a+'/cancel','POST')).state, 'cancelled');
  assert.equal((await call(watch)).state,'cancelled');
  const crash = randomUUID();
  await call('tasks','POST',{ ...input, id:crash, model:'stall' });
  await stop();
  await start(library);
  assert.equal((await call("chats")).instanceID,instanceID);
  assert.equal((await fetch(path+'library')).status, 401);
  const index = await call('library');
  assert.deepEqual(index.files.map(f => f.name), ['共享.md']);
  const getDoc = () => fetch(path+'library/'+index.files[0].id, {headers:{Authorization:'Bearer fixture'}});
  assert.equal(await (await getDoc()).text(), '资料');
  writeFileSync(join(library, '共享.md'), '修订资料');
  assert.equal((await getDoc()).status, 404);
  const updated = await call('library');
  assert.equal(index.source, updated.source);
  assert.notEqual(index.files[0].id,updated.files[0].id);
  assert(!JSON.stringify(updated).includes(dir));
  await stop();
  await start(library, '1');
  const nested = await call('library');
  assert.deepEqual(nested.files.map(x=>x.name).sort(),['notes/scan.png','共享.md']);
  assert.equal(nested.files.find(x=>x.name==='共享.md').id,updated.files[0].id);
  const scan = nested.files.find(x=>x.name.endsWith('.png'));
  assert.equal(await (await fetch(path+'library/'+scan.id,{headers:{Authorization:'Bearer fixture'}})).text(),'fixture-image');
  assert.equal((await call(job)).content, '你好');
  assert.equal((await call('tasks/'+crash)).state, 'interrupted');
  const stale = await call(mint, 'POST');
  await call(job, 'DELETE');
  assert.equal((await fetch(path+job, { headers:{Authorization:'Bearer fixture'} })).status,404);
  await call('tasks','POST',input);
  const reused = await fetch(path+job+'/receipt',{headers:{Authorization:'TapMyAIReceipt '+stale.token}});
  assert.equal(reused.status,401);
  await call(job+'/receipt');
  await call(job, 'DELETE');
});
