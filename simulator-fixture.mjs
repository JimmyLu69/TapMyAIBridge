// Optional simulator integration fixture. No user's Strata, model or settings required.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, writeFileSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import http from 'node:http';

const dir = mkdtempSync(join(tmpdir(), 'sim-strata-'));
mkdirSync(join(dir, 'data'));
writeFileSync(join(dir, 'data', 'state.json'), JSON.stringify({serving:{apiKey:'fixture'}}));
for (const name of ['tasks.mjs','bridge.mjs','local.mjs']) copyFileSync(new URL(name,import.meta.url), join(dir,name));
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
const port = http.createServer().listen(0,'127.0.0.1');
await once(port,'listening');
const address = port.address().port;
port.close();
const child = spawn(process.execPath,['bridge.mjs'], {cwd:dir,env:{...process.env, STRATA_HOME:dir,
  STRATA_BRIDGE_HOST:'127.0.0.1',STRATA_LIBRARY_DIR:'',STRATA_API_HOST:'127.0.0.1',STRATA_BRIDGE_PORT:String(address),STRATA_API_PORT:String(api.address().port)},stdio:'inherit'});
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
process.stdin.destroy();
rmSync(dir,{recursive:true,force:true});
