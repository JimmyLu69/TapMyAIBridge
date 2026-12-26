// Optional simulator integration fixture. No user's Strata, model or settings required.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';
import { issuePairing } from './pairing.mjs';
import { phoneKey } from './local.mjs';

const dir = mkdtempSync(join(tmpdir(), 'sim-strata-'));
mkdirSync(join(dir, 'data'));
writeFileSync(join(dir, 'data', 'state.json'), JSON.stringify({serving:{apiKey:'fixture'}}));
for (const name of ['tasks.mjs','bridge.mjs','local.mjs','pairing.mjs','downloads.mjs']) copyFileSync(new URL(name,import.meta.url), join(dir,name));
const api = http.createServer(async (req,res) => {
  if (req.headers.authorization !== 'Bearer fixture') { res.writeHead(401); res.end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.url === '/v1/models') {
    res.writeHead(200, {'Content-Type':'application/json'});
    res.end('{"data":[{"id":"Demo-A"},{"id":"Demo-B"}]}');
    return;
  }
  res.writeHead(200, {'Content-Type':'text/event-stream'});
  const delta = item => res.write('data: '+JSON.stringify({choices:[{delta:item}]})+'\n\n');
  delta({reasoning_content:'先核对日程。'});
  setTimeout(() => delta({content:'周五上午十点'}), 250);
  setTimeout(() => {
    delta({content:'开会，地点不变。'});
    res.end('data: {"choices":[],"usage":{"completion_tokens":16}}\n\ndata: [DONE]\n\n');
  }, body.includes('Demo-B') ? 1450 : 850);
}).listen(0,'127.0.0.1');
await once(api,'listening');
// Optional multi-service mode uses disposable loopback servers only. Write the
// single-use test code to a caller-owned private path, never to stdout.
const pairFile = process.env.TAPMYAI_FIXTURE_PAIR_FILE;
const extras = [], services = ['strata'];
const config = { STRATA_HOME:dir, STRATA_BRIDGE_HOST:'127.0.0.1',STRATA_LIBRARY_DIR:'',
  STRATA_PORT:String(api.address().port),STRATA_API_HOST:'127.0.0.1',STRATA_API_PORT:String(api.address().port) };
if (pairFile) for (const name of ['ollama','lmstudio']) {
  services.push(name);
  phoneKey(dir,name,true);
  writeFileSync(join(dir,name+'.upstream-key'),'test-'+name);
  const server = http.createServer(async (req,res) => {
    if (req.headers.authorization !== 'Bearer test-'+name) { res.writeHead(401); res.end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    function json(data) { res.writeHead(200,{'Content-Type':'application/json'}); res.end(JSON.stringify(data)); }
    if (req.url === '/v1/models') return json({data:[{id:name}]});
    if (req.url === '/api/pull' && name === 'ollama') return json({status:'success'});
    if (req.url === '/api/v1/models/download' && name === 'lmstudio') return json({status:'already_downloaded'});
    if (req.url === '/api/tags'  || req.url === '/api/ps') return json({models:[{name,context_length:32768,capabilities:['completion','vision']}]});
    if (req.url === '/api/v1/models') return json({models:[{key:name,capabilities:{vision:true},loaded_instances:[{id:'fixture-id',config:{context_length:8192}}]}]});
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end(); return; }
    const body = JSON.parse(raw);
    const messages = body.messages;
    if (body.model !== name || !messages?.length || raw.includes('hidden-step') ||
        (messages.at(-1).content.includes?.('Step 1') && !raw.includes('ollama-ok'))) {
      res.writeHead(422); res.end(); return;
    }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write('data: {"choices":[{"delta":{"reasoning_content":"hidden-step"}}]}\n\n');
    setTimeout(() => {
      const prompt = messages.at(-1)?.content;
      const content = prompt?.startsWith?.('Calculate (17') ? '299' :
        prompt?.startsWith?.('Read "Riley') ? '{"red":7,"blue":4}' :
        prompt?.startsWith?.('Sort these words') ? 'apple|kiwi|pear|plum' : name+'-ok-'+messages.length;
      res.end('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}],usage:{completion_tokens:5}})+'\n\ndata: [DONE]\n\n');
    },300);
  }).listen(0,'127.0.0.1');
  await once(server,'listening');
  config['TAPMYAI_'+name.toUpperCase()+'_PORT'] = String(server.address().port);
  extras.push(server);
}
config.TAPMYAI_SERVICES = services.join(',');
config.TAPMYAI_MODEL_DOWNLOADS = pairFile ? 'ollama,lmstudio' : '';
const port = http.createServer().listen(0,'127.0.0.1');
await once(port,'listening');
const address = port.address().port;
port.close();
config.STRATA_BRIDGE_PORT = String(address);
const child = spawn(process.execPath,['bridge.mjs'], {cwd:dir,env:{...process.env,...config},stdio:'inherit'});
if (pairFile) writeFileSync(pairFile,issuePairing(dir,config),{mode:0o600,flag:'wx'});
console.log('Bridge',address,'API',api.address().port);
const close = () => child.kill();
const timer = setTimeout(close,360000);
process.on('SIGTERM',close);
process.on('SIGINT',close);
process.stdin.on('data',close);
await once(child,'exit');
clearTimeout(timer);
api.closeAllConnections();
api.close();
for (const server of extras) { server.closeAllConnections(); server.close(); }
process.stdin.destroy();
rmSync(dir,{recursive:true,force:true});
