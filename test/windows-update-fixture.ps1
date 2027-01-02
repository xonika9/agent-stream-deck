param([string]$Repository)
$ErrorActionPreference = 'Stop'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $Repository 'launcher\Start-AgentDeck.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Launcher parser errors' }
foreach ($function in $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
  Invoke-Expression $function.Extent.Text
}
$fixture = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture | Out-Null
$originalLocalAppData = $env:LOCALAPPDATA
try {
  $env:LOCALAPPDATA = $fixture
  $state = Join-Path $fixture 'CodexDeck'
  New-Item -ItemType Directory -Path $state | Out-Null
  # Model unknown live SSH using the real migrator, not a JS port of its logic.
  function Get-CimInstance { [pscustomobject]@{ Name = 'ssh.exe'; CommandLine = 'ssh.exe -N -L 127.0.0.1:40000:127.0.0.1:40000 unknown' } }
  function Stop-Process { throw 'Unknown SSH must never be stopped' }
  [IO.File]::WriteAllText((Join-Path $state 'relay-tunnel.pid'), '1234')
  $privateConfig = '{"sshHost":"saved-alias","url":"ws://127.0.0.1:47651","token":"fixture-private"}'
  [IO.File]::WriteAllText((Join-Path $state 'relay-client.json'), $privateConfig)
  $failed = $false
  try { Stop-LegacyRelayTunnel } catch { $failed = $_.Exception.Message -match 'migration incomplete' }
  if (-not $failed) { throw 'Unproven ownership must reject migration' }
  if ((Get-Content -LiteralPath (Join-Path $state 'relay-client.json') -Raw) -cne $privateConfig) { throw 'Private settings changed' }
  $script:stoppedOwned = $false
  function Get-CimInstance { [pscustomobject]@{ Name = 'ssh.exe'; CommandLine = 'ssh.exe -N -T -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -L 127.0.0.1:47651:127.0.0.1:47651 saved-alias' } }
  function Stop-Process { $script:stoppedOwned = $true }
  function Wait-Process { }
  function Get-Process { $null }
  Stop-LegacyRelayTunnel
  if (-not $script:stoppedOwned -or (Test-Path (Join-Path $state 'relay-tunnel.pid'))) { throw 'Proven owned tunnel was not retired' }
  if ((Get-Content -LiteralPath (Join-Path $state 'relay-client.json') -Raw) -cne $privateConfig) { throw 'Owned cleanup changed private settings' }
  $source = Join-Path $fixture 'source'
  New-Item -ItemType Directory -Path $source | Out-Null
  foreach ($name in @('Start-AgentDeck.ps1', 'Watch-AgentDeck.ps1')) { Copy-Item (Join-Path $Repository "launcher/$name") (Join-Path $source $name) }
  $fallback = Join-Path $fixture 'release/agent-deck-launcher'
  New-Item -ItemType Directory -Path $fallback -Force | Out-Null
  # Exercise the actual autonomous CLI bundle, including its entry-point guard, with ws bundled in.
  # Single-quoted JS literals: Windows PowerShell strips embedded double quotes from native arguments.
  & node --input-type=module -e 'import { build } from ''esbuild''; import { pathToFileURL } from ''node:url''; const { buildOptions } = await import(pathToFileURL(process.argv[3]).href); await build({ ...buildOptions(''windows'', true), entryPoints:[process.argv[1]], outfile:process.argv[2] });' (Join-Path $Repository 'launcher/runtime-override.ts') (Join-Path $fallback 'runtime-override.mjs') (Join-Path $Repository 'scripts/build-options.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Fixture runtime build failed' }
  $originalScriptRoot = $PSScriptRoot
  $originalSystemRoot = $env:SystemRoot
  if ($IsWindows -eq $false) {
    $env:SystemRoot = Join-Path $fixture 'system'
    $shim = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    New-Item -ItemType Directory -Path (Split-Path $shim -Parent) -Force | Out-Null
    [IO.File]::WriteAllText($shim, ("#!/bin/sh`nexec '" + (Join-Path $PSHOME 'pwsh') + "' `"`$@`"`n"))
    & /bin/chmod 755 $shim
  }
  try {
    $bundleFunction = $ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-WatcherBundle' }, $false)[0]
    # AST extraction has no file-backed automatic script root; bind only that
    # intrinsic path to the fixture, retaining the executed function body.
    Invoke-Expression ($bundleFunction.Extent.Text.Replace('$PSScriptRoot', ("'" + $source.Replace("'", "''") + "'")))
    $prepared = Get-WatcherBundle
    if (-not (Test-Path (Join-Path $prepared.SourceRoot 'runtime-override.mjs'))) { throw 'Autonomous runtime bundle was not staged' }
    if (Test-Path (Join-Path $prepared.SourceRoot 'node_modules')) { throw 'Staged launcher bundle must not include node_modules' }
    Remove-Item -LiteralPath $prepared.SourceRoot -Recurse -Force
    [IO.File]::WriteAllText((Join-Path $fallback 'runtime-override.mjs'), 'throw new Error("broken runtime");')
    $failed = $false
    try { Get-WatcherBundle | Out-Null } catch { $failed = $_.Exception.Message -match 'runtime cannot load' }
    if (-not $failed) { throw 'Broken autonomous runtime must fail before watcher stop' }
  } finally { $PSScriptRoot = $originalScriptRoot; $env:SystemRoot = $originalSystemRoot }
  # Execute the actual readiness consumer against the OS process boundary.
  $readyPath = Join-Path $state 'watcher-ready.json'
  $readySystemRoot = $env:SystemRoot
  $env:SystemRoot = $fixture
  try {
    function Start-Process {
      param($FilePath, $WindowStyle, [switch]$PassThru, $ArgumentList)
      $process = [pscustomobject]@{ Id = 555; HasExited = ($script:readyScenario -eq 'exited') }
      $process | Add-Member -MemberType ScriptMethod -Name Refresh -Value { }
      if ($script:readyScenario -ne 'missing') {
        $token = if ($script:readyScenario -eq 'stale') { 'old-startup-token' } else { $ArgumentList[-1] }
        [IO.File]::WriteAllText($readyPath, (@{ pid = 555; token = $token } | ConvertTo-Json -Compress))
      }
      return $process
    }
    function Get-Date {
      $script:readyClockCalls++
      if ($script:readyClockCalls -eq 1) { return [DateTime]::UtcNow }
      return [DateTime]::UtcNow.AddMinutes(1)
    }
    foreach ($scenario in @('current', 'stale', 'exited', 'missing')) {
      $script:readyScenario = $scenario
      $script:readyClockCalls = 0
      Remove-Item -LiteralPath $readyPath -Force -ErrorAction SilentlyContinue
      $failure = ''
      try { Start-BridgeWatcher $source } catch { $failure = $_.Exception.Message }
      if ($scenario -eq 'current' -and $failure) { throw "Fresh readiness was rejected: $failure" }
      if ($scenario -in @('stale', 'missing') -and $failure -notmatch 'did not confirm startup') { throw "Invalid readiness accepted: $scenario" }
      if ($scenario -eq 'exited' -and $failure -notmatch 'exited before confirming startup') { throw 'Exited watcher was accepted' }
    }
    Write-Host 'Watcher readiness fixture passed (4 cases; mocked process boundary).'
  } finally {
    Remove-Item Function:Start-Process, Function:Get-Date
    $env:SystemRoot = $readySystemRoot
  }
  # A separate real process holds the named mutex longer than the updater limit.
  $holderPath = Join-Path $fixture 'holder.ps1'
  $heldPath = Join-Path $fixture 'held'
  [IO.File]::WriteAllText($holderPath, ('$m = [Threading.Mutex]::new($true, "Local\CodexDeckBridgeWatcher"); [IO.File]::WriteAllText("' + $heldPath + '", "held"); Start-Sleep -Seconds 40; $m.ReleaseMutex(); $m.Dispose()'))
  $interpreter = if ($IsWindows -eq $false) { Join-Path $PSHOME 'pwsh' } else { Join-Path $PSHOME 'powershell.exe' }
  $holder = Start-Process -FilePath $interpreter -ArgumentList @('-NoProfile', '-File', $holderPath) -PassThru
  try {
    $deadline = (Get-Date).AddSeconds(5)
    while (-not (Test-Path $heldPath) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 50 }
    if (-not (Test-Path $heldPath)) { throw 'Fixture mutex holder failed' }
    $failed = $false
    try { Request-WatcherStop } catch { $failed = $_.Exception.Message -match 'did not release its mutex' }
    if (-not $failed -or -not (Test-Path (Join-Path $state 'watcher.stop'))) { throw 'Busy old watcher must time out with stop marker retained' }
  } finally { Microsoft.PowerShell.Management\Stop-Process -Id $holder.Id -Force -ErrorAction SilentlyContinue }
  # The pre-rename root moves in one step; an empty new root is replaced, a populated one is never merged over.
  $agentState = Join-Path $fixture 'AgentDeck'
  if ((Get-StateRoot) -ne $state) { throw 'Unmigrated legacy data must stay in use' }
  New-Item -ItemType Directory -Path $agentState | Out-Null
  Move-LegacyStateRoot
  if (Test-Path -LiteralPath $state) { throw 'Legacy state root was not moved' }
  if ((Get-Content -LiteralPath (Join-Path $agentState 'relay-client.json') -Raw) -cne $privateConfig) { throw 'Migration changed private settings' }
  if ((Get-StateRoot) -ne $agentState) { throw 'Migrated state root is not in use' }
  New-Item -ItemType Directory -Path $state | Out-Null
  [IO.File]::WriteAllText((Join-Path $state 'relay-client.json'), 'stale-fixture')
  Move-LegacyStateRoot 3>$null
  if ((Get-Content -LiteralPath (Join-Path $state 'relay-client.json') -Raw) -cne 'stale-fixture') { throw 'Legacy root changed although both roots exist' }
  if ((Get-Content -LiteralPath (Join-Path $agentState 'relay-client.json') -Raw) -cne $privateConfig) { throw 'Newer data was overwritten' }
  if ((Get-StateRoot) -ne $agentState) { throw 'The new root must win when both exist' }
  foreach ($name in @('Configure-CodexDeckRelay.ps1', 'Configure-CodexDeckMobile.ps1', 'mobile-pairing.mjs', 'Start-CodexDeck.ps1', 'Watch-CodexDeck.ps1', 'retained.txt')) { [IO.File]::WriteAllText((Join-Path $fixture $name), 'fixture') }
  New-Item -ItemType Directory -Path (Join-Path $fixture 'node_modules\ws\lib') -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path $fixture 'node_modules\ws\lib\websocket.js'), 'legacy')
  Install-WatcherBundle ([pscustomobject]@{ SourceRoot = $fixture }) $fixture | Out-Null
  if (Test-Path (Join-Path $fixture 'Configure-CodexDeckRelay.ps1')) { throw 'Same-root update retained retired script' }
  if (Test-Path (Join-Path $fixture 'Watch-CodexDeck.ps1')) { throw 'Same-root update retained the pre-rename watcher' }
  if (Test-Path (Join-Path $fixture 'node_modules')) { throw 'Same-root update retained legacy node_modules/ws' }
  if (-not (Test-Path (Join-Path $fixture 'retained.txt'))) { throw 'Unrelated file deleted' }
  Write-Host 'Windows update ownership, state-root migration, and same-root cleanup fixture passed.'
} finally {
  $env:LOCALAPPDATA = $originalLocalAppData
  Remove-Item -LiteralPath $fixture -Recurse -Force
}
