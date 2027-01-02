#requires -Version 5.1
using namespace System.Windows.Forms
using namespace System.Drawing

$ErrorActionPreference = 'Stop'
$services = [ordered]@{
    strata='Strata'; ollama='Ollama'; lmstudio='LM Studio'; llamacpp='llama.cpp'
    vllm='vLLM'; sglang='SGLang'; mlx='MLX'; omlx='oMLX'; jan='Jan'
    localai='LocalAI'; xinference='Xinference'; openai='OpenAI compatible'
}
$actions = [ordered]@{
    install=@('Install','安装'); pair=@('Pair phone','配对手机')
    status=@('Check status','检查状态'); diagnose=@('Diagnose','诊断')
    repair=@('Repair','修复'); update=@('Update','更新')
    'auto-on'=@('Daily updates on','开启每日更新'); 'auto-off'=@('Daily updates off','关闭每日更新')
    uninstall=@('Uninstall','卸载')
}

$portDefaults = [ordered]@{
    strata=47832; ollama=11434; lmstudio=1234; llamacpp=8080; vllm=8000
    sglang=30000; mlx=8080; omlx=8000; jan=1337; localai=8080; xinference=9997
    openai=8080; desktop=47831; bridge=47835
}
function Get-PortKey($name) {
    switch ($name) {
        strata { return 'STRATA_API_PORT' }
        desktop { return 'STRATA_PORT' }
        bridge { return 'STRATA_BRIDGE_PORT' }
        default { return 'TAPMYAI_' + $name.ToUpperInvariant() + '_PORT' }
    }
}

function Read-BridgeSettings($root) {
    $settings = @{ Selected=@(); Ports=@{} }
    $dirs = @('TapMyAIBridge','StrataChatBridge' | ForEach-Object { Join-Path $root $_ } |
        Where-Object { Test-Path -LiteralPath $_ })
    if ($dirs.Count -gt 1) { throw 'Duplicate installation' }
    if (!$dirs.Count) { return $settings }
    $path = Join-Path $dirs[0] 'bridge-config.json'
    if (!(Test-Path -LiteralPath $path)) { return $settings }
    $config = [IO.File]::ReadAllText($path) | ConvertFrom-Json
    if (!$config) { throw 'Invalid settings' }
    $settings.Selected = @('strata')
    if ($config.TAPMYAI_SERVICES) {
        $settings.Selected = @($config.TAPMYAI_SERVICES -split ',' | ForEach-Object { $_.Trim().ToLowerInvariant() })
    }
    foreach ($name in $portDefaults.Keys) {
        $key = Get-PortKey $name
        if ($config.$key -match '^[0-9]{1,5}$' -and [int]$config.$key -ge 1 -and [int]$config.$key -le 65535) {
            $settings.Ports[$name] = [int]$config.$key
        }
    }
    return $settings
}

function Get-InstalledVersion {
    foreach ($name in 'TapMyAIBridge','StrataChatBridge') {
        $path = Join-Path (Join-Path $env:LOCALAPPDATA $name) 'bridge.mjs'
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            $match = Select-String -LiteralPath $path -Pattern "^const VERSION = '(\d+\.\d+\.\d+)';" | Select-Object -First 1
            if ($match) { return $match.Matches[0].Groups[1].Value }
        }
    }
    return ''
}

function Get-DiagnosticText([string]$outputText) {
    $lines = foreach ($line in ($outputText -split '\r?\n')) {
        if ($line -match '^([a-z0-9]+) / (Bridge|API|Desktop|桌面端)( \([0-9]+\))? — .{1,200}$' -and
            $services.Contains($Matches[1]) -and
            $line -notmatch '://|Bearer|token|secret|password|key\s*[:=]|[A-Za-z0-9_-]{40}') { $line }
    }
    return ($lines -join [Environment]::NewLine)
}

function New-BridgeCommand([string]$action, [string[]]$selection, $ports=@{}, $locale="en") {
    if (!$actions.Contains($action)) { throw 'Invalid action' }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = [IO.Path]::Combine($env:SystemRoot,'System32','cmd.exe')
    $info.WorkingDirectory = $PSScriptRoot
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.EnvironmentVariables.Remove('TAPMYAI_SERVICES')
    if ($action -eq 'install') {
        if (!$selection.Count) { throw 'Missing selection' }
        foreach ($name in $selection) {
            if (!$services.Contains($name)) { throw 'Invalid service' }
        }
        $used = @{}
        foreach ($name in (@('bridge','desktop','strata') + @($selection | Where-Object { $_ -ne 'strata' }))) {
            $port = if ($ports.Contains($name)) { [int]$ports[$name] } else { $portDefaults[$name] }
            if ($port -lt 1 -or $port -gt 65535) { throw 'Invalid port' }
            if ($used.ContainsKey($port) -and ($selection -contains 'strata' -or $used[$port] -eq 'bridge' -or
                $name -eq 'strata' -or $used[$port] -notin @('desktop','strata'))) {
                throw [ArgumentException]::new([string]$port)
            }
            $used[$port] = $name
            $info.EnvironmentVariables[(Get-PortKey $name)] = [string]$port
        }
        $info.EnvironmentVariables['TAPMYAI_SERVICES'] = $selection -join ','
    }
    # Only diagnostics may use a pipe. Pairing requires a real console.
    if ($action -eq 'pair') {
        $info.Arguments = '/d /c start "TapMyAI Bridge" /wait "%SystemRoot%\System32\cmd.exe" /d /c Windows-GUI.cmd pair'
    } elseif ($action -eq 'diagnose') {
        $info.EnvironmentVariables['LC_ALL'] = $locale
        $info.RedirectStandardOutput = $true
        $info.StandardOutputEncoding = [Text.Encoding]::UTF8
        $info.Arguments = '/d /c Install-Windows.cmd diagnose <nul 2>nul'
    } else {
        $info.Arguments = "/d /c Install-Windows.cmd $action <nul >nul 2>&1"
    }
    return $info
}

function Get-ResultText($action, $code) {
    if ($action -eq 'pair' -and $code -eq 0) {
        return @('Pairing window closed. Check the connection on your phone.','配对窗口已关闭，请在手机上确认连接。')
    }
    if ($code -eq 3) {
        return @('Bridge is busy. Wait for chats, tasks and downloads to finish, then try again.',
                 'Bridge 正忙。请等对话、任务和下载结束后再试。')
    }
    if ($action -eq 'repair' -and $code -eq 4) {
        return @('Bridge restarted. Click Diagnose to check the model servers.',
                 'Bridge 已重启。请点击“诊断”检查模型服务。')
    }
    if ($code -ne 0) {
        return @("Failed ($code). Run Install-Windows.cmd $action in a terminal for details.",
                 "操作失败 ($code)。请在终端运行 Install-Windows.cmd $action 查看详情。")
    }
    switch ($action) {
        status { return @('Bridge is responding.','Bridge 响应正常。') }
        install { return @('Installed. Choose Pair phone to connect.','安装完成。选择“配对手机”进行连接。') }
        diagnose { return @('Diagnostics passed.',
                            '诊断通过。') }
        default { return @("$($actions[$action][0]) completed.","$($actions[$action][1])完成。") }
    }
}

if ($MyInvocation.InvocationName -eq '.') { return }
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Application]::EnableVisualStyles()
$form = [Form]::new()
$form.Text = 'TapMyAI Bridge 2.2.0'
$form.Font = [SystemFonts]::MessageBoxFont
$form.StartPosition = 'CenterScreen'
$form.AutoScroll = $true
$form.MaximumSize = [Screen]::FromPoint([Cursor]::Position).WorkingArea.Size
$form.AutoSize = $true
$form.AutoSizeMode = 'GrowAndShrink'
$form.AutoScaleMode = 'Font'
$grid = [TableLayoutPanel]::new()
$grid.AutoSize = $true
$grid.AutoSizeMode = 'GrowAndShrink'
$grid.ColumnCount = 3
$grid.Padding = [Padding]::new(12)
$form.Controls.Add($grid)

function Add-ItemControl($control, $column, $row, $span=1) {
    $control.AutoSize = $true
    $control.Anchor = 'Left,Right'
    $control.TabIndex = $grid.Controls.Count
    $grid.Controls.Add($control,$column,$row)
    $grid.SetColumnSpan($control,$span)
}

$language = [ComboBox]::new()
$language.DropDownStyle = 'DropDownList'
$language.AccessibleName = 'Language / 语言'
$language.Items.AddRange([object[]]@('English','中文'))
$language.SelectedIndex = [int]([cultureinfo]::CurrentUICulture.TwoLetterISOLanguageName -eq 'zh')
$heading = [Label]::new()
Add-ItemControl $heading 0 0 2
Add-ItemControl $language 2 0
$message = @('Ready.','就绪。')
try { $settings = Read-BridgeSettings $env:LOCALAPPDATA }
catch {
    $settings = @{ Selected=@(); Ports=@{} }
    $message = @('Could not load settings. Check the installation.','无法读取配置，请检查安装目录。')
}
$checks = @()
$fields = @{}
$labels = @{}
foreach ($key in $portDefaults.Keys) {
    $col = $fields.Count % 3
    $row = 1 + 2 * [math]::Floor($fields.Count / 3)
    if ($services.Contains($key)) {
        $box = [CheckBox]::new()
        $box.Text = $services[$key]
        $box.Checked = $settings.Selected -contains $key
        $box.Tag = $key
        $checks += $box
    } else {
        $box = [Label]::new()
    }
    $labels[$key] = $box
    Add-ItemControl $box $col $row
    $field = [NumericUpDown]::new()
    $field.Minimum = 1
    $field.Maximum = 65535
    $field.Value = $portDefaults[$key]
    if ($settings.Ports.ContainsKey($key)) { $field.Value = $settings.Ports[$key] }
    $fields[$key] = $field
    Add-ItemControl $field $col ($row + 1)
}
$buttons = @()
foreach ($key in $actions.Keys) {
    $button = [Button]::new()
    $button.Tag = $key
    $button.MinimumSize = [Size]::new(150,34)
    $button.Add_Click({ Start-BridgeAction $this.Tag })
    Add-ItemControl $button ($buttons.Count % 3) (11 + [math]::Floor($buttons.Count / 3))
    $buttons += $button
}
$result = [Label]::new()
$result.MaximumSize = [Size]::new(460,0)
$result.MinimumSize = [Size]::new(0,45)
$result.UseMnemonic = $false
Add-ItemControl $result 0 14 3
$details = [TextBox]::new()
$details.Multiline = $true
$details.ReadOnly = $true
$details.ScrollBars = 'Vertical'
$details.MinimumSize = [Size]::new(0,110)
$details.Visible = $false
Add-ItemControl $details 0 15 3
function Sync-PortFields {
    foreach ($check in $checks) {
        $fields[$check.Tag].Enabled = $check.Checked
    }
    $fields.desktop.Enabled = $labels.strata.Checked
}
foreach ($check in $checks) { $check.Add_CheckedChanged({ Sync-PortFields }) }
Sync-PortFields
$jobProcess = $null
$timer = [Timer]::new()
$timer.Interval = 200

function Refresh-Window {
    $i = $language.SelectedIndex
    $heading.Text = @('Select services and check their ports.','勾选要保留的服务，核对端口后安装。')[$i]
    $checks[-1].Text = @('OpenAI compatible','兼容 OpenAI')[$i]
    $labels.strata.Text = 'Strata API'
    $labels.desktop.Text = @('Strata Desktop','Strata 桌面端')[$i]
    $labels.bridge.Text = 'Bridge'
    foreach ($key in $fields.Keys) {
        $fields[$key].AccessibleName = $labels[$key].Text + @(' port',' 端口')[$i]
    }
    $details.AccessibleName = @('Diagnostic results','诊断结果')[$i]
    foreach ($button in $buttons) { $button.Text = $actions[$button.Tag][$i] }
    $result.Text = $script:message[$i]
}

function Set-OperationState($process, $notice) {
    $script:jobProcess = $process
    $script:message = $notice
    foreach ($item in ($buttons + $checks + @($fields.Values))) { $item.Enabled = !$process }
    if (!$process) { Sync-PortFields }
    $timer.Enabled = [bool]$process
    Refresh-Window
}

function Start-BridgeAction($action) {
    if ($script:jobProcess) { return }
    $i = $language.SelectedIndex
    $selection = @($checks | Where-Object Checked | ForEach-Object Tag)
    if ($action -eq 'install' -and !$selection.Count) {
        Set-OperationState $null @('Select at least one service.','请至少选择一项服务。')
        $checks[0].Focus() | Out-Null
        return
    }
    if ($action -eq 'auto-on') {
        $question = @('Check GitHub daily at noon and install newer stable releases when idle?',
                      '每天中午检查 GitHub，在 Bridge 空闲时自动安装新的稳定版？')[$i]
        if ([MessageBox]::Show($form,$question,$form.Text,'YesNo','Question','Button2') -ne 'Yes') { return }
    }
    if ($action -eq 'uninstall') {
        $question = @('Uninstall TapMyAI Bridge?','确定卸载 TapMyAI Bridge？')[$i]
        if ([MessageBox]::Show($form,$question,$form.Text,'YesNo','Warning','Button2') -ne 'Yes') { return }
    }
    $notice = @("$($actions[$action][0])…","正在$($actions[$action][1])…")
    if ($action -eq 'pair') {
        $notice = @('Pair in the separate window, then press a key there to finish.',
                    '请在新窗口中配对，完成后在该窗口按任意键结束。')
    }
    try {
        $ports = @{}
        foreach ($key in $fields.Keys) { $ports[$key] = $fields[$key].Value }
        $info = New-BridgeCommand $action $selection $ports (@('en','zh')[$i])
        $details.Clear()
        $details.Visible = $false
        $script:activeAction = $action
        $child = [Diagnostics.Process]::Start($info)
        if ($action -eq 'diagnose') { $script:reading = $child.StandardOutput.ReadToEndAsync() }
    } catch [ArgumentException] {
        if ($_.Exception.Message -notmatch '^[0-9]{1,5}$') {
            Set-OperationState $null @('Invalid installer arguments.','安装参数无效。')
            return
        }
        $conflict = $_.Exception.Message
        Set-OperationState $null @("Port $conflict is used twice. Choose distinct ports.","端口 $conflict 重复，请修改端口。")
        return
    } catch {
        Set-OperationState $null @('Could not start the installer.','无法启动安装程序。')
        return
    }
    Set-OperationState $child $notice
}

$timer.Add_Tick({
    if ($script:jobProcess.HasExited) {
        if ($script:activeAction -eq 'diagnose') {
            if (!$script:reading.IsCompleted) { return }
            if ($script:reading.Status -eq 'RanToCompletion') {
                $details.Text = Get-DiagnosticText $script:reading.Result
                $details.Visible = $details.Text.Length -gt 0
            }
            $script:reading = $null
        }
        $code = $script:jobProcess.ExitCode
        $script:jobProcess.Dispose()
        $summary = Get-ResultText $script:activeAction $code
        if ($code -eq 0 -and $script:activeAction -in @('status','update','install','repair')) {
            try {
                $v = Get-InstalledVersion
                if ($v) {
                    $summary[0] += " Installed version: $v."
                    $summary[1] += " 当前版本 $v。"
                }
            } catch { }
        }
        Set-OperationState $null $summary
    }
})
$form.Add_FormClosing({ param($sender,$eventArgs)
    if ($script:jobProcess -and $eventArgs.CloseReason -eq 'UserClosing') { $eventArgs.Cancel = $true }
})
$language.Add_SelectedIndexChanged({ Refresh-Window })
Refresh-Window
try { [Application]::Run($form) }
finally { $timer.Dispose(); $form.Dispose() }
