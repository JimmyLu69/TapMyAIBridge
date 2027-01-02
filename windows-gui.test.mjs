import { diagnose } from './diagnostics.mjs';
import { defaults } from './local.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, copyFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const read = name => readFileSync(new URL(name, import.meta.url), 'utf8');
const gui = read('Windows-GUI.ps1');
const launcher = read('Windows-GUI.cmd').replaceAll('\r', '');
const actions = ['install','status','diagnose','repair','update','auto-on','auto-off','uninstall','pair'];

test('Windows GUI uses the service list and bilingual action labels', () => {
  assert.ok(gui.startsWith('\uFEFF')); // Windows PowerShell 5.1
  const defaults = read('local.mjs').match(/export const defaults = \{([^}]+)\}/)[1];
  const keys = ['strata', ...Array.from(defaults.matchAll(/(\w+):/g), m => m[1])];
  const options = gui.split('$services = [ordered]@{')[1].split('}')[0];
  assert.deepEqual(Array.from(options.matchAll(/(\w+)='/g), m => m[1]), keys);
  for (const action of actions) {
    assert.match(gui, new RegExp("'?" + action + "'?=@\\('[^']+','[一-龥]+'.*?\\)"));
  }
});

test('pair uses a separate paused console and other actions discard output', () => {
  assert.match(gui, /start "TapMyAI Bridge" \/wait .*Windows-GUI.cmd pair/);
  assert.match(launcher, /:pair\ncall Install-Windows.cmd pair\nset "result=%errorlevel%"\npause\nexit \/b %result%/);
  assert.match(gui, /Install-Windows.cmd \$action <nul >nul 2>&1/);
  assert.doesNotMatch(gui, /WaitForExit|StandardError|Start-Transcript/i);
  assert.equal(gui.match(/RedirectStandardOutput/g).length, 1);
  assert.match(gui, /elseif \(\$action -eq 'diagnose'\) \{[^}]*RedirectStandardOutput/);
  assert.match(gui, /StandardOutput\.ReadToEndAsync/);
  assert.match(gui, /Daily updates on/);
  assert.doesNotMatch(gui, /auto-start|自启动/);
  assert.match(gui, /\.HasExited/);
});

test('GUI ports match installer defaults and diagnostic filter handles mock failures', async t => {
  const ports = Object.fromEntries(Array.from(gui.matchAll(/(\w+)=(\d+)\b/g), m => [m[1], +m[2]]));
  for (const [key, port] of Object.entries({...defaults, strata:47832, desktop:47831, bridge:47835})) {
    assert.equal(ports[key], port);
  }
  const [allow, deny] = Array.from(gui.matchAll(/\$line -(?:not)?match '([^']+)'/g), m => new RegExp(m[1],'i'));
  const visible = line => allow.test(line) && !deny.test(line);
  const lines = [];
  t.mock.method(console,'log',line => lines.push(line));
  t.mock.method(globalThis,'fetch',async () => { throw Error('private-token'); });
  assert.equal(await diagnose({STRATA_BRIDGE_HOST:'127.0.0.1', TAPMYAI_SERVICES:'strata,ollama'}),false);
  assert.equal(lines.length,5);
  assert.ok(lines.every(visible));
  assert.ok(!visible('ollama / API (11434) — Bearer private-token'));
  assert.ok(!visible('tapmyai://pair/secret'));
});

test('PowerShell dispatch against an isolated mock installer', t => {
  const win = process.platform === 'win32';
  const exe = win ? 'powershell.exe' : process.env.GUI_TEST_PWSH;
  if (!exe) return t.skip('Set GUI_TEST_PWSH for non-Windows PowerShell checks');
  const dir = mkdtempSync(join(process.cwd(), 'GUI test & '));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  copyFileSync(new URL('Windows-GUI.ps1', import.meta.url), join(dir,'Windows-GUI.ps1'));
  writeFileSync(join(dir,'Install-Windows.cmd'), '@echo off\r\n>seen.txt echo %1,%TAPMYAI_SERVICES%\r\necho mock-secret\r\nexit /b 7\r\n');
  const script = `
    $ErrorActionPreference = "Stop"
    . ./Windows-GUI.ps1
    $env:TAPMYAI_SERVICES = 'inherited'
    New-Item -ItemType Directory TapMyAIBridge | Out-Null
    '{"TAPMYAI_SERVICES":"mlx,localai","TAPMYAI_MLX_PORT":"8181","secret":"mock-secret"}' | Set-Content ./TapMyAIBridge/bridge-config.json
    $settings = Read-BridgeSettings $pwd.Path
    if (($settings.Selected -join ',') -ne 'mlx,localai' -or $settings.Ports.mlx -ne 8181) { throw 'preselection' }
    $custom = New-BridgeCommand install $settings.Selected $settings.Ports
    if ($custom.EnvironmentVariables['TAPMYAI_MLX_PORT'] -ne '8181') { throw 'port' }
    $caught = $false
    try { New-BridgeCommand install @('mlx','localai') } catch [ArgumentException] { $caught = $true }
    if (!$caught) { throw 'duplicate ports' }
    foreach ($key in '${actions.join("','")}') {
      $info = New-BridgeCommand $key @('ollama','lmstudio')
      if ($info.WorkingDirectory -ne $pwd.Path) { throw 'wrong directory' }
      $expected = if ($key -eq 'install') { 'ollama,lmstudio' } else { '' }
      if ([string]$info.EnvironmentVariables['TAPMYAI_SERVICES'] -ne $expected) { throw 'selection leak' }
      if ($key -eq 'pair') {
        if (!$info.Arguments.EndsWith('Windows-GUI.cmd pair')) { throw 'pair' }
      } else {
        if ($key -eq 'diagnose') {
          if (!$info.RedirectStandardOutput -or $info.Arguments -ne '/d /c Install-Windows.cmd diagnose <nul 2>nul') { throw 'diagnose' }
        } elseif ($info.Arguments -ne "/d /c Install-Windows.cmd $key <nul >nul 2>&1") { throw 'dispatch' }
        if ($env:OS -eq 'Windows_NT') {
          $child = [Diagnostics.Process]::Start($info)
          if ($key -eq 'diagnose') {
            $read = $child.StandardOutput.ReadToEndAsync()
            if (!$read.Wait(5000) -or (Get-DiagnosticText $read.Result)) { throw 'secret leak' }
          }
          if (!$child.WaitForExit(5000) -or $child.ExitCode -ne 7) { throw 'exit' }
          if ((Get-Content seen.txt) -ne "$key,$expected") { throw 'mock invocation' }
        }
      }
      foreach ($code in 0,7) {
        if ((Get-ResultText $key $code).Count -ne 2) { throw 'translation' }
      }
    }
    if ($env:TAPMYAI_SERVICES -ne 'inherited') { throw 'parent changed' }
    foreach ($bad in 'install','status & echo') {
      try { New-BridgeCommand $bad @() } catch { continue }
      throw 'invalid input accepted'
    }
    $env:LOCALAPPDATA = $pwd.Path
    "const VERSION = '2.2.0';" | Set-Content ./TapMyAIBridge/bridge.mjs
    if ((Get-InstalledVersion) -ne '2.2.0') { throw 'version' }
    Write-Output 'dispatch verified'
  `;

  const run = spawnSync(exe, ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',script],
    {cwd:dir, encoding:'utf8', env: {...process.env, SystemRoot:process.env.SystemRoot || dir, HOME:dir, POWERSHELL_TELEMETRY_OPTOUT:'1'}});
  assert.equal(run.status,0,run.stderr);
  assert.match(run.stdout,/dispatch verified/);
  assert.doesNotMatch(run.stdout,/mock-secret/);
});
