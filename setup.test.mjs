import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configuration, pickAddress, serviceFile, installIdentity } from './setup.mjs';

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
