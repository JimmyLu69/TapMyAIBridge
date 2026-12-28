import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync, crc32 } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateAction } from './updater.mjs';

function zip(version='2.10.0', extra='updater.mjs', mode=0o100644) {
  const records = [], index = [];
  let offset = 0;
  for (const file of ['setup.mjs','bridge.mjs',extra]) {
    const name = Buffer.from('TapMyAIBridge/'+file);
    const data = Buffer.from("const VERSION = '"+version+"';");
    const packed = deflateRawSync(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20,4);
    header.writeUInt16LE(8,8);
    header.writeUInt32LE(crc32(data),14);
    header.writeUInt32LE(packed.length,18);
    header.writeUInt32LE(data.length,22);
    header.writeUInt16LE(name.length,26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry,6,4);
    entry.writeUInt16LE(file === extra ? mode : 0o100644,40);
    entry.writeUInt32LE(offset,42);
    records.push(header,name,packed);
    index.push(entry,name);
    offset += header.length+name.length+packed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(3,8);
  end.writeUInt16LE(3,10);
  end.writeUInt32LE(Buffer.concat(index).length,12);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...records,...index,end]);
}

function fixture(t) {
  const root = mkdtempSync(join(process.cwd(),'.updater-test-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const dir = join(root,'TapMyAIBridge');
  mkdirSync(dir);
  writeFileSync(join(dir,'.managed'),'TapMyAIBridge managed install v1');
  writeFileSync(join(dir,'bridge.mjs'),"const VERSION = '2.9.0';");
  const state = {dir, calls:[], urls:[], tag:'v2.10.0', data:zip()};
  state.invoke = (action='update') => updateAction(action,dir,{
    platform:'win32',
    async fetcher(url) {
      state.urls.push(url);
      const name = 'TapMyAIBridge-windows.zip';
      const digest = 'sha256:'+createHash('sha256').update(state.data).digest('hex');
      const browser_download_url = 'https://github.com/JimmyLu69/TapMyAIBridge/releases/download/'+state.tag+'/'+name;
      if (url === browser_download_url) return new Response(state.data);
      assert.equal(url,'https://api.github.com/repos/JimmyLu69/TapMyAIBridge/releases/latest');
      return Response.json({tag_name:state.tag,draft:false,prerelease:false,assets:[{name,digest,browser_download_url,...state.asset}]});
    },
    execute(exe,args,env) {
      state.calls.push({exe,args,env});
      if (!env) {
        assert.equal(readFileSync(args[0],'utf8'),"const VERSION = '2.10.0';");
        if (state.fail) throw new Error('busy');
      }
    }
  });
  return state;
}

test('newer verified release delegates once to setup and cleans up on success or failure',async t => {
  const s = fixture(t);
  await s.invoke();
  assert.equal(s.calls.length,1);
  assert.equal(s.calls[0].exe,process.execPath);
  assert.equal(s.calls[0].args[1],'install-silent');
  assert.ok(!existsSync(s.calls[0].args[0]));
  s.fail = true;
  await assert.rejects(s.invoke(),/busy/);
  assert.ok(!existsSync(join(s.dir,'.update-lock')));
});

test('equal and older releases skip download and installation',async t => {
  const s = fixture(t);
  for (s.tag of ['v2.9.0','v2.8.99']) await s.invoke();
  assert.equal(s.urls.length,2);
  assert.deepEqual(s.calls,[]);
});

test('rejects unverified, mismatched, unsafe or malformed packages before execution',async t => {
  const s = fixture(t);
  for (s.asset of [{digest:null},{digest:'sha256:'+'0'.repeat(64)},{browser_download_url:'https://example.org/'}])
    await assert.rejects(s.invoke(),/asset|digest/);
  s.asset = {};
  for (s.data of [zip('2.9.0'),zip(undefined,'../evil.mjs'),zip(undefined,'link.mjs',0o120777),Buffer.alloc(10)])
    await assert.rejects(s.invoke(),/version|archive/);
  s.tag = 'v2.10.0-beta';
  await assert.rejects(s.invoke(),/version/);
  assert.deepEqual(s.calls,[]);
});

test('only explicit opt-in registers daily limited task and opt-out removes managed task',async t => {
  const s = fixture(t);
  await s.invoke('auto-on');
  await s.invoke('auto-off');
  assert.deepEqual(s.urls,[]);
  assert.deepEqual(s.calls.map(c => c.env.BRIDGE_MODE),['auto-on','auto-off']);
  const {args,env} = s.calls[0];
  assert.equal(env.BRIDGE_SETUP,join(s.dir,'setup.mjs'));
  assert.match(args.at(-1),/-Daily/);
  assert.match(args.at(-1),/-RunLevel Limited/);
  assert.match(args.at(-1),/Description -ne/);
  assert.match(args.at(-1),/Unregister-ScheduledTask/);
});

test('concurrent or unmanaged updates never reach GitHub',async t => {
  const s = fixture(t);
  const lock = join(s.dir,'.update-lock');
  mkdirSync(lock);
  await assert.rejects(s.invoke(),{code:'EEXIST'});
  assert.ok(existsSync(lock));
  writeFileSync(join(s.dir,'.managed'),'unknown');
  await assert.rejects(s.invoke(),/Managed/);
  await assert.rejects(s.invoke('auto-on'),/Managed/);
  assert.deepEqual(s.urls,[]);
  assert.deepEqual(s.calls,[]);
});
