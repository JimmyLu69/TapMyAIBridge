import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { ComputerTasks, streamDeadline } from './tasks.mjs';
import { forward, relay } from './local.mjs';

class Fail extends Error {
  constructor(status,code,message) { super(message); Object.assign(this,{status,code}); }
}
function phone() {
  const res = new Writable({write(chunk,encoding,done) { res.emit('chunk',chunk); done(); }});
  res.writeHead = () => { res.headersSent = true; };
  return res;
}
// Drive only the stream clocks, leaving fetch and test runner timers alone.
function clocks(t) {
  const original = globalThis.setTimeout;
  const timers = [];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args) => {
    const timer = original(fn,ms,...args);
    if (ms === 300000 || ms === 120000) timers.push({ms,fire:fn,timer});
    return timer;
  });
  return timers;
}
function stalled(signal,chunk) {
  return new Response(new ReadableStream({
    start(controller) {
      if (chunk) controller.enqueue(Buffer.from(chunk));
      signal.addEventListener('abort',()=>controller.error(signal.reason),{once:true});
    }
  }));
}

test('idle deadline slides, then clears', t => {
  const timers = clocks(t);
  const clear = t.mock.method(globalThis,'clearTimeout');
  const c = new AbortController();
  const d = streamDeadline(c);
  d.progress();
  assert.deepEqual(timers.map(row=>row.ms),[300000,120000]);
  assert.equal(clear.mock.calls[0].arguments[0],timers[0].timer);
  const refresh = t.mock.method(timers[1].timer,'refresh');
  d.progress();
  assert.equal(refresh.mock.callCount(),1);
  d.close();
  assert.equal(clear.mock.calls.at(-1).arguments[0],timers[1].timer);
  assert.equal(c.signal.aborted,false);
});

for (const name of ['ollama','strata']) {
  test(name+' timeout before headers returns 504 without replay', async t => {
    const timers = clocks(t);
    const mock = t.mock.method(globalThis,'fetch',(_, {signal}) => new Promise((_,reject) =>
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true})));
    const res = phone();
    const request = forward({name,port:1,upstreamKey:()=>''},{method:'POST'},res,
      '/v1/chat/completions',async()=>({stream:true}),Fail);
    await Promise.resolve();
    timers[0].fire();
    await assert.rejects(request,{status:504,code:'stream-timeout'});
    assert.equal(mock.mock.callCount(),1);
    assert.equal(res.listenerCount('close'),0);
  });
}

for (const disconnect of [true,false]) {
  test('agent partial response '+(disconnect?'disconnect':'idle timeout')+' detaches once',async t=>{
    const timers = clocks(t);
    let upstream;
    const mock = t.mock.method(globalThis,'fetch',async (_, {signal}) => stalled(upstream=signal,'{}\n'));
    const res = phone();
    const chunk = once(res,'chunk');
    const request = relay({method:'POST'},res,'http://mock/api/chat/attach',{}, {},Fail,
      {name:'strata',streaming:true,agentError:assert.fail});
    await chunk;
    assert.equal(timers.at(-1).ms,120000);
    if (disconnect) res.destroy();
    else timers.at(-1).fire();
    await request;
    assert.ok(upstream.aborted && res.destroyed && !res.writableFinished);
    assert.equal(mock.mock.callCount(),1);
  });
}

test('partial task survives idle timeout and duplicate submission',async t=>{
  const timers = clocks(t);
  const mock = t.mock.method(globalThis,'fetch',async (_, {signal}) =>
    stalled(signal,'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
  const tasks = new ComputerTasks('.',1,Fail);
  tasks.persist = () => {};
  const input = {id:randomUUID(),prompt:'fixture',model:'mock'};
  const job = tasks.submit(input,'');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(job.content,'partial');
  timers.at(-1).fire();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(job.state,'interrupted');
  assert.equal(job.error,'Stream timed out');
  assert.equal(tasks.scheduler.busy,false);
  assert.equal(tasks.submit(input,''),job);
  assert.equal(job.content,'partial');
  assert.equal(mock.mock.callCount(),1);
});
