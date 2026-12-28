import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnose } from './diagnostics.mjs';
import { defaults } from './local.mjs';

function healthy(url) {
  if (url.endsWith('/bridge/health')) {
    return Response.json({code:url.includes('/local/') ? 'bad-local-key' : 'bad-key'}, {status:401});
  }
  return Response.json(url.endsWith('/api/native') ? {available:true} : {data:[{id:'private'}]});
}

async function run(t, config, reply = healthy, locale = 'en') {
  const previous = process.env.LC_ALL;
  process.env.LC_ALL = locale;
  t.after(() => {
    if (previous === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = previous;
  });
  const lines = [];
  const urls = [];
  t.mock.method(console,'log',line => lines.push(line));
  t.mock.method(globalThis,'fetch',async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect,'error');
    assert.equal(options.credentials,'omit');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.method ?? 'GET','GET');
    assert.deepEqual(Object.keys(options.headers ?? {}),url.endsWith('/api/native') ?
      ['x-strata-client','x-strata-window'] : []);
    return reply(url);
  });
  const ok = await diagnose({STRATA_BRIDGE_HOST:'127.0.0.1',...config});
  const output = lines.join('\n');
  assert.doesNotMatch(output,/private/);
  return {ok,urls,output};
}

test('all selected providers use separate anonymous probes and configured ports', async t => {
  const names = Object.keys(defaults);
  const config = {TAPMYAI_SERVICES:['strata',...names].join(','),STRATA_BRIDGE_PORT:'49000'};
  names.forEach((name,i) => config['TAPMYAI_' + name.toUpperCase() + '_PORT'] = 50000+i);
  const {ok,urls,output} = await run(t,config);
  assert.equal(ok,true);
  assert.equal(urls.length,3 + names.length*2);
  names.forEach((name,i) => {
    assert.ok(urls.includes('http://127.0.0.1:49000/local/'+name+'/bridge/health'));
    assert.ok(urls.includes('http://127.0.0.1:'+(50000+i)+'/v1/models'));
  });
  assert.match(output,/Models listed: 1/);
});

test('failed routes and offline servers leave other results visible in Chinese', async t => {
  const {ok,output} = await run(t,{TAPMYAI_SERVICES:'jan,ollama,lmstudio'},url => {
    if (url.includes('/jan/')) return Response.json({code:'bad-key',error:'private'},{status:401});
    if (url.includes(':11434/')) throw Error('private');
    if (url.includes(':1337/')) return new Response('private');
    return healthy(url);
  },'zh_CN.UTF-8');
  assert.equal(ok,false);
  assert.match(output,/jan \/ Bridge \(47835\) — 失败/);
  assert.match(output,/TAPMYAI_JAN_PORT/);
  assert.match(output,/请启动服务并检查 TAPMYAI_OLLAMA_PORT/);
  assert.match(output,/lmstudio \/ API \(1234\) — 模型数量：1/);
});

test('protected and empty listings have explicit guidance', async t => {
  const {ok,output} = await run(t,{TAPMYAI_SERVICES:'jan,mlx'},url =>
    url.includes(':1337/') ? new Response('private',{status:401}) :
    url.includes(':8080/') ? Response.json({data:[]}) : healthy(url));
  assert.equal(ok,true);
  assert.match(output,/Models unverified.*jan.upstream-key/);
  assert.match(output,/load a model/);
});

test('legacy Strata detects missing key independently of desktop and API', async t => {
  const {ok,output,urls} = await run(t,{},url => url.endsWith('/bridge/health') ?
    Response.json({code:'no-key'},{status:503}) : healthy(url));
  assert.equal(ok,false);
  assert.match(output,/STRATA_HOME/);
  assert.ok(urls.includes('http://127.0.0.1:47831/api/native'));
  assert.ok(urls.includes('http://127.0.0.1:47832/v1/models'));
});

test('invalid addresses and ports never become request targets', async t => {
  const {ok,urls} = await run(t,{TAPMYAI_SERVICES:'strata,jan',STRATA_BRIDGE_HOST:'private.example',
    STRATA_API_HOST:'private.example',TAPMYAI_JAN_PORT:'80@private.example'});
  assert.equal(ok,false);
  assert.deepEqual(urls,['http://127.0.0.1:47831/api/native']);
});

test('unknown services fail without echoing configuration', async t => {
  const {ok,urls} = await run(t,{TAPMYAI_SERVICES:'private'});
  assert.equal(ok,false);
  assert.deepEqual(urls,[]);
});
