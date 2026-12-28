@echo off
setlocal
set "BRIDGE_SETUP=%~dp0setup.mjs"
set "BRIDGE_ACTION=%~1"
if not defined BRIDGE_ACTION set "BRIDGE_ACTION=install"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command ^
 "$ErrorActionPreference='Stop'; $action=$env:BRIDGE_ACTION; if ($action -eq 'diagnose') { [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false) }; $tmp=$null; try {" ^
 "$bins=@((Join-Path $env:LOCALAPPDATA 'TapMyAIBridge\node.exe'),(Join-Path $env:LOCALAPPDATA 'StrataChatBridge\node.exe'),(Join-Path $env:LOCALAPPDATA 'Programs\Strata\node\node.exe'),(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source));" ^
 "foreach ($bin in $bins) { if ($bin -and (Test-Path -LiteralPath $bin)) { $v=(& $bin --version); if ($v -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22) { & $bin $env:BRIDGE_SETUP $action; exit $LASTEXITCODE } } };" ^
 "$arch=$env:PROCESSOR_ARCHITECTURE; if($env:PROCESSOR_ARCHITEW6432){$arch=$env:PROCESSOR_ARCHITEW6432};" ^
 "if($arch -eq 'ARM64'){ $target='arm64'; $sha='d195496fd982b3eb399836039a4e94a110c887aa500d33ac3e4c0a4f347de096' } elseif($arch -eq 'AMD64'){ $target='x64'; $sha='48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e' } else { throw 'Install Node.js 22+ for your architecture first.' };" ^
 "$tmp=Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString()+'.exe'); Write-Host 'Downloading Node.js v24.24.0';" ^
 "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing ('https://nodejs.org/dist/v24.24.0/win-'+$target+'/node.exe') -OutFile $tmp;" ^
 "if((Get-FileHash -Algorithm SHA256 -LiteralPath $tmp).Hash -ne $sha){ throw 'Node.js SHA-256 mismatch.' }; & $tmp $env:BRIDGE_SETUP $action --private-node; exit $LASTEXITCODE" ^
 "} finally { if ($tmp -and (Test-Path -LiteralPath $tmp)) {Remove-Item -LiteralPath $tmp} }"
set "result=%errorlevel%"
if "%~1"=="" pause
exit /b %result%
