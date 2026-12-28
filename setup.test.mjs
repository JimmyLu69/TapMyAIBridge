import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeStage, configuration, pickAddress, serviceFile, installIdentity, activateInstallation, checkRunningBridge, selectedServices, previousServices } from './setup.mjs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pairingCommand } from './setup.mjs';

test('Pairing instructions run from any folder and preserve quoted paths without printing a secret', t => {
  const root = mkdtempSync(join(tmpdir(),"Bridge 设置 ' Olli "));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'setup.mjs'),"console.log(process.argv.at(-1))");
  const win = process.platform === 'win32';
  const cmd = pairingCommand(process.platform, process.execPath, root, 'ollama');
  const result = spawnSync(win ? 'powershell.exe' : 'sh',win ? ['-NoProfile','-NonInteractive','-Command',cmd] : ['-c',cmd],
    {encoding:'utf8',cwd:tmpdir()});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'pair-ollama');
  assert(!cmd.includes('tapmyai://'));
  assert.match(pairingCommand('win32',"C:\\User's folder\\node.exe",root),/^& 'C:.*User''s folder.* 'pair'$/);
  assert.match(pairingCommand('win32',null,root,'ollama'),/^& '.*Install-Windows\.cmd' 'pair-ollama'$/);
  if (!win) {
    writeFileSync(join(root,'install.sh'),'printf "%s" "$1"');
    const retry = spawnSync('sh',['-c',pairingCommand('linux',null,root,'llamacpp')],{encoding:'utf8',cwd:tmpdir()});
    assert.equal(retry.status,0,retry.stderr);
    assert.equal(retry.stdout,'pair-llamacpp');
  }
  assert.throws(()=>pairingCommand('linux','node',root,'unlisted'));
});

test('Pairing checks the configured services locally, with no credentials, before issuing a code', async t => {
  const requests = [];
  const server = createServer((req,res) => {
    requests.push([req.url,req.headers.authorization]);
    res.writeHead(401,{'Content-Type':'application/json'});
    res.end(JSON.stringify({code:req.url.startsWith('/local/') ? 'bad-local-key' : 'bad-key'}));
  });
  t.after(() => server.close());
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const cfg = {STRATA_BRIDGE_HOST:'127.0.0.1', STRATA_BRIDGE_PORT:String(server.address().port), TAPMYAI_SERVICES:'ollama,strata'};
  await checkRunningBridge(cfg,{});
  assert.deepEqual(requests.sort(),[['/bridge/health',undefined],['/local/ollama/bridge/health',undefined]]);
  await assert.rejects(checkRunningBridge({...cfg, STRATA_BRIDGE_HOST:'100.64.0.1'},{}));
  await assert.rejects(checkRunningBridge({...cfg, STRATA_BRIDGE_PORT:'0'},{}));
  assert.equal(requests.length,2);
  await new Promise(done => server.close(done));
  await assert.rejects(checkRunningBridge(cfg,{}));
});

test('An upgrade follows a changed Tailscale address only when Strata previously used that same host', () => {
  const old = {STRATA_BRIDGE_HOST:'100.64.1.2',STRATA_API_HOST:'100.64.1.2'};
  assert.equal(configuration({},old,'100.64.1.3',tmpdir()).STRATA_API_HOST,'100.64.1.3');
  assert.equal(configuration({},{...old,STRATA_API_HOST:'127.0.0.1'},'100.64.1.3',tmpdir()).STRATA_API_HOST,'127.0.0.1');
  assert.throws(()=>configuration({STRATA_API_HOST:'100.64.1.2'},old,'100.64.1.3',tmpdir()));
});

test('Chinese setup help explains pairing and what uninstall retains', () => {
  const run = spawnSync(process.execPath, ['setup.mjs','help'], {cwd:new URL('.',import.meta.url),
    encoding:'utf8',env:{...process.env,LC_ALL:'zh_CN.UTF-8'}});
  assert.equal(run.status,0);
  assert.match(run.stdout,/配对码/);
  assert.match(run.stdout,/保留数据和密钥/);
});

test('A dry run distinguishes proposed addresses from working credentials', t => {
  const home = mkdtempSync(join(tmpdir(),'bridge preview '));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  for (const locale of ['en_US.UTF-8','zh_CN.UTF-8']) {
    const result = spawnSync(process.execPath, ['setup.mjs','check'], {cwd:new URL('.',import.meta.url),
      encoding:'utf8',env:{...process.env,LC_ALL:locale,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,
        STRATA_BRIDGE_HOST:'127.0.0.1',TAPMYAI_SERVICES:'ollama',STRATA_LIBRARY_DIR:''}});
    assert.equal(result.status,0,result.stderr);
    assert.match(result.stdout,/local\/ollama\/v1/);
    assert.match(result.stdout,locale.startsWith('zh') ? /仅检查配置/ : /Configuration preview/);
    assert.doesNotMatch(result.stdout,/ollama\.key/);
  }
  assert.deepEqual(readdirSync(home),[]);
});

test('Staging, service registration and startup failures preserve the old installation', async t => {
  const root = mkdtempSync(join(tmpdir(),'Bridge 升级 '));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const files = [{name:'bridge.mjs',text:'new'},{name:'added.mjs',text:'new file'},{name:'bridge-config.json',text:'new config'}];
  const initial = {'bridge.mjs':'old','bridge-config.json':'old config','ollama.key':'private','other.json':'history'};
  const read = name => readFileSync(join(root,name),'utf8');
  for (const [name,text] of Object.entries(initial)) writeFileSync(join(root,name),text);
  for (const failure of ['copy','ready','start','verify',null]) {
    const calls = [];
    const op = name => () => {
      calls.push(name);
      assert.equal(read('bridge.mjs'),['start','verify','cancel'].includes(name) ? 'new' : 'old');
      if (name==='restore') {
        assert(!readdirSync(root).includes('added.mjs'));
        assert.equal(read('bridge-config.json'),'old config');
      }
      if (failure===name) throw new Error('fixture '+name);
    };
    const install = activateInstallation(root,failure==='copy' ? [...files,{name:'extra',from:join(root,'missing')}] : files,
      Object.fromEntries(['stop','ready','start','verify','cancel','restore'].map(name=>[name,op(name)])));
    if (!failure) {
      await install;
      assert.deepEqual(calls,['stop','ready','start','verify']);
      for (const file of files) assert.equal(read(file.name),file.text);
    } else {
      await assert.rejects(install,failure==='copy' ? /ENOENT/ : /Restored the previous Bridge installation|已恢复到之前的 Bridge 版本/);
      assert.deepEqual(calls, failure==='copy' ? [] : failure==='ready' ? ['stop','ready','restore'] :
        ['stop','ready','start',...(failure==='verify' ? ['verify'] : []),'cancel','restore']);
      assert.deepEqual(readdirSync(root).sort(),Object.keys(initial).sort());
      for (const [name,text] of Object.entries(initial)) assert.equal(read(name),text);
    }
    assert.equal(read('ollama.key'),'private');
    assert.equal(read('other.json'),'history');
    assert(!readdirSync(root).some(name=>name.startsWith('.update-')));
  }
});

test('A failed recovery keeps the old files and reports the recovery directory instead of claiming success', async t => {
  const root = mkdtempSync(join(tmpdir(),'bridge recovery '));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'bridge.mjs'),'previous');
  await assert.rejects(activateInstallation(root,[{name:'bridge.mjs',text:'new'}],{
    stop(){}, ready(){}, start(){}, verify(){throw new Error('offline');}, cancel(){},
    restore(){throw new Error('old service unreachable');}
  }),error => /old service unreachable/.test(error.message) && error.message.includes(join(root,'.update-')));
  assert.equal(readFileSync(join(root,'bridge.mjs'),'utf8'),'previous');
  assert(readdirSync(root).some(name=>name.startsWith('.update-')));
});

test('Service selection retries mistakes and a failed first install does not silently add Strata', () => {
  const menu = ['strata','ollama','lmstudio'];
  assert.deepEqual(selectedServices('2， 3, 2',menu),['ollama','lmstudio']);
  for (const input of ['0','2,','  ','2a','4','-1','1.5']) assert.equal(selectedServices(input,menu),null);
  assert.deepEqual(previousServices({}),[]);
  assert.deepEqual(previousServices({STRATA_BRIDGE_PORT:'47835'}),['strata']);
  assert.deepEqual(previousServices({TAPMYAI_SERVICES:'ollama'}),['ollama']);
});

test('A failed first installation cancels the new service without deleting unrelated data', async t => {
  const root = mkdtempSync(join(tmpdir(),'bridge new '));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'keep'),'unchanged');
  let cancelled = 0;
  await assert.rejects(activateInstallation(root,[{name:'bridge.mjs',text:'new'}],{
    ready(){}, start(){}, verify(){throw new Error('offline');}, cancel(){cancelled++;}
  }),/offline/);
  assert.equal(cancelled,1);
  assert.deepEqual(readdirSync(root),['keep']);
});

test('New installs use TapMyAI and upgrades preserve the managed service and data', () => {
  for (const windows of [true, false]) {
    const base = tmpdir();
    const fresh = installIdentity(base, windows, () => false);
    assert.equal(fresh.dir, join(base, windows ? 'TapMyAIBridge' : '.tapmyai-bridge'));
    assert.equal(fresh.label, 'io.github.jimmylu69.tapmyaibridge');
    assert.equal(fresh.linuxUnit, 'tapmyai-bridge.service');
    assert.equal(fresh.name, 'TapMyAIBridge');
    const old = join(base, windows ? 'StrataChatBridge' : '.stratachat-bridge');
    const upgrade = installIdentity(base, windows, path => path === old);
    assert.equal(upgrade.dir, old);
    assert.equal(upgrade.marker, 'StrataChatBridge managed install v1');
    assert.equal(upgrade.name, 'StrataChatBridge');
    assert.equal(upgrade.label, 'io.github.jimmylu69.stratachatbridge');
    assert.equal(upgrade.linuxUnit, 'stratachat-bridge.service');
    assert.throws(() => installIdentity(base, windows, () => true), /duplicate/);
  }
});

test('Detect local Tailscale only, not arbitrary carrier addresses', () => {
  const interfaces = {Ethernet:[{address:'100.64.0.9'}], tailscale0:[{address:'100.127.255.10'}]};
  assert.equal(pickAddress('', '', interfaces),'100.127.255.10');
  assert.equal(pickAddress('', '100.64.0.9', interfaces),'100.64.0.9');
  assert.equal(pickAddress('127.0.0.1', '', {}),'127.0.0.1');
  for (const ip of ['0.0.0.0','::','192.168.0.2','100.128.0.2','100.63.255.1','100.64.1.2']) {
    assert.throws(() => pickAddress(ip, '', interfaces));
  }
  assert.throws(() => pickAddress('', '', {Ethernet:interfaces.Ethernet}));
});

test('Installer only persists non-secret options and validates ports', () => {
  const config = configuration({SECRET:'fixture'}, { apiKey:'fixture' }, '127.0.0.1', tmpdir());
  assert.equal(config.STRATA_API_PORT,'47832');
  assert.equal(config.STRATA_BRIDGE_PORT,'47835');
  assert(!JSON.stringify(config).includes('fixture'));
  for (const env of [{STRATA_API_HOST:'example.org'}, {STRATA_BRIDGE_PORT:'0'}, {STRATA_API_PORT:'47831'},
                    {STRATA_PORT:'70000'}, {STRATA_LIBRARY_DIR:tmpdir()}, {STRATA_HOME:'relative'}]) {
    assert.throws(() => configuration(env, {}, '127.0.0.1',tmpdir()));
  }
});

test('User services quote paths', () => {
  const mac = serviceFile('darwin','/a & b/node','/用户/test<file>');
  assert(mac.includes('/a &amp; b/node'));
  assert(mac.includes('test&lt;file&gt;'));
  if (process.platform === 'darwin') {
    assert.equal(spawnSync('/usr/bin/plutil',['-lint','-'],{input:mac}).status, 0);
  }
  const linux = serviceFile('linux','/a b/node','/tmp/a%u/$abc/bridge.mjs');
  assert(linux.includes('ExecStart="/a b/node" "/tmp/a%%u/$$abc/bridge.mjs"'));
  assert.throws(() => serviceFile('linux','node','a\nb'));
});

test('Check mode handles spaces, missing credentials and loopback without installing a service', t => {
  const root = mkdtempSync(join(tmpdir(),'strata setup '));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const env = {...process.env, HOME:root, USERPROFILE:root, LOCALAPPDATA:root, STRATA_HOME:root,
    STRATA_BRIDGE_HOST:'127.0.0.1',STRATA_API_HOST:'127.0.0.1',STRATA_LIBRARY_DIR:''};
  const check = () => spawnSync(process.execPath,['setup.mjs','check'], {env,encoding:'utf8',cwd:new URL('.',import.meta.url)});
  assert.notEqual(check().status,0);
  mkdirSync(join(root,'data'));
  writeFileSync(join(root,'data','state.json'),JSON.stringify({serving:{apiKey:'fixture-value'}}));
  const result = check();
  assert.equal(result.status,0,result.stderr);
  const windows = process.platform === 'win32';
  const launcher = spawnSync(windows ? 'cmd.exe' : 'sh',
    windows ? ['/d','/c','Install-Windows.cmd','check'] : ['./install.sh','check'],
    {env,encoding:'utf8',cwd:new URL('.',import.meta.url),timeout:20000});
  assert.equal(launcher.status,0,launcher.stderr);
  assert(launcher.stdout.includes('127.0.0.1:47835'));
  assert(result.stdout.includes('Strata Base URL: http://127.0.0.1:47835/v1'));
  assert(!result.stdout.includes('fixture-value'));
  assert(!existsSync(join(root,'.stratachat-bridge')) && !existsSync(join(root,'StrataChatBridge')));
  assert(!existsSync(join(root,'.tapmyai-bridge')) && !existsSync(join(root,'TapMyAIBridge')));
});

test('Bridge refuses an unconfigured or non-private listener', () => {
  for (const host of ['','0.0.0.0','192.168.1.23','100.128.0.1','localhost']) {
    const result = spawnSync(process.execPath,['bridge.mjs'],{cwd:new URL('.',import.meta.url),timeout:5000,
      encoding:'utf8',env:{...process.env,STRATA_BRIDGE_HOST:host}});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Tailscale IPv4/);
  }
});

test('Bundled Node fallbacks are pinned for both CPU architectures', () => {
  for (const [file,count] of [['install.sh',4],['Install-Windows.cmd',2]]) {
    const script = readFileSync(new URL(file,import.meta.url),'utf8');
    assert.equal(new Set(script.match(/[a-f0-9]{64}/g)).size,count);
  }
});

test('Staging cleanup retries a busy handle and a pending directory deletion', async () => {
  const stage = join(tmpdir(), '.update-fixture');
  let attempts = 0;
  await removeStage(stage, async path => {
    assert.equal(path, stage);
    if (++attempts === 1) throw Object.assign(new Error('busy'), {code:'EBUSY'});
  }, async () => attempts < 3 ? ['.update-fixture'] : []);
  assert.equal(attempts, 3);
  await assert.rejects(removeStage(stage, async () => { throw new Error('disk error'); }), /disk error/);
});

test('Rollback moves newly added modules out of the live directory even with an open reader', async t => {
  const {openSync, closeSync} = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(),'bridge reader '));
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:5}));
  let reader;
  try {
    await assert.rejects(activateInstallation(root,[{name:'added.mjs',text:'new'}],{
      stop(){}, ready(){}, start(){ reader=openSync(join(root,'added.mjs'),'r'); },
      verify(){throw new Error('offline');}, cancel(){},
      restore(){
        assert(!readdirSync(root).includes('added.mjs'));
        const stage = readdirSync(root).find(name=>name.startsWith('.update-'));
        assert.equal(readFileSync(join(root,stage,'added.mjs'),'utf8'),'new');
        closeSync(reader);
        reader = undefined;
      }
    }), /Restored the previous Bridge installation|已恢复到之前的 Bridge 版本/);
    assert.deepEqual(readdirSync(root),[]);
  } finally { if (reader !== undefined) closeSync(reader); }
});

test('Windows task preflight accepts an absent task but rejects conflicts and scheduler faults', t => {
  const shell = process.platform === 'win32' ? 'powershell.exe' : process.env.GUI_TEST_PWSH;
  if (!shell) return t.skip('PowerShell unavailable');
  const source = readFileSync(new URL('setup.mjs',import.meta.url),'utf8');
  const ps = source.split('function windows(')[1].split('String.raw`')[1].split('`')[0];
  const run = body => spawnSync(shell,['-NoProfile','-NonInteractive','-Command',
    'function Get-ScheduledTask { [CmdletBinding()]param([string]$TaskPath,[string]$TaskName) ' +
    'if ($TaskName) { Write-Error missing; return }; ' + body + ' }\n' + ps],
    {encoding:'utf8',env:{...process.env,BRIDGE_ACTION:'check',BRIDGE_TASK:'TapMyAIBridge',BRIDGE_MARKER:'managed'}});
  const empty = run('return');
  assert.equal(empty.status,0,empty.stderr);
  assert.equal(empty.stdout.trim(),'');
  const current = run("[pscustomobject]@{TaskName='TapMyAIBridge';Description='managed';Actions=@(@{Execute='node.exe'})}");
  assert.equal(current.status,0,current.stderr);
  assert.equal(current.stdout.trim(),'node.exe');
  for (const body of ["throw 'scheduler inaccessible'", "[pscustomobject]@{TaskName='StrataChatBridge'}",
    "[pscustomobject]@{TaskName='TapMyAIBridge';Description='foreign'}"]) assert.equal(run(body).status,1);
});
