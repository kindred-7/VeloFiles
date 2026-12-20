# Run after scripts/package-windows.ps1. Exercise reinstall and uninstall with
# the staged app and generated Inno hooks in a disposable registry subtree.
[CmdletBinding()]
param([string]$InstallerScript = ".nsh/out/VeloFiles.iss")
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../scripts/package-windows.ps1"
$compiler = Resolve-IsccExecutable ""
if (!$compiler) { throw 'Inno Setup 6 is required.' }
$id = [guid]::NewGuid().ToString('N')
$work = (New-Item -ItemType Directory -Path (Join-Path $repoRoot ".nsh\explorer-test-$id")).FullName
$app = Join-Path $work 'Test Install'
$exe = Join-Path $app 'VeloFiles.exe'
$prefix = "Software\VeloFilesTest-$id"
$classes = "$prefix\Classes"
$user = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
  [Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64)
$keys = @(
  'Folder\shell\open\command'
  'Folder\shell\explore\command'
  'Directory\shell\open\command'
  'CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command'
)

function Initialize-TestHandlers([bool]$Mixed) {
  foreach ($relative in $keys) {
    $key = $user.CreateSubKey("$classes\$relative")
    try {
      $command = if ($relative -eq $keys[3]) { '"{0}"' -f $exe } else { '"{0}" "%1"' -f $exe }
      $key.SetValue('', $command)
      $key.SetValue('DelegateExecute', '')
      if ($Mixed) {
        if ($relative -eq $keys[0]) {
          $key.SetValue('Keep', 'custom')
          $key.CreateSubKey('Child').Dispose()
        } elseif ($relative -eq $keys[1]) {
          $key.SetValue('', '"C:\Other\VeloFiles.exe" "{0}"' -f $exe)
        } elseif ($relative -eq $keys[2]) {
          $key.SetValue('DelegateExecute', 'other-handler')
        } else {
          $key.SetValue('', '"\\?\{0}"' -f $exe)
        }
      }
    } finally { $key.Dispose() }
  }
}

function Assert-LegacyHandlers {
  foreach ($relative in $keys) {
    $key = $user.OpenSubKey("$classes\$relative")
    if (!$key) { throw "Missing legacy handler: $relative" }
    try {
      $expected = if ($relative -eq $keys[3]) { '"{0}"' -f $exe } else { '"{0}" "%1"' -f $exe }
      if ($key.GetValue('') -ne $expected -or $key.GetValue('DelegateExecute') -ne '') {
        throw "Legacy association changed before the new uninstall: $relative"
      }
    } finally { $key.Dispose() }
  }
}

function Assert-TestHandlers([bool]$Mixed) {
  foreach ($relative in $keys) {
    $key = $user.OpenSubKey("$classes\$relative")
    try {
      if (!$Mixed -or $relative -eq $keys[3]) {
        if ($key) { throw "Stale key: $relative" }
      } elseif ($relative -eq $keys[0]) {
        if ($key.ValueCount -ne 1 -or $key.GetValue('Keep') -ne 'custom' -or $key.SubKeyCount -ne 1) {
          throw 'Unrelated registry data changed'
        }
      } elseif ($relative -eq $keys[1]) {
        if ($key.GetValue('') -ne ('"C:\Other\VeloFiles.exe" "{0}"' -f $exe) -or $key.ValueCount -ne 2) {
          throw 'Unrelated handler changed'
        }
      } elseif ($key.ValueCount -ne 1 -or $key.GetValue('DelegateExecute') -ne 'other-handler') {
        throw 'Nonempty delegate changed'
      }
    } finally { if ($key) { $key.Dispose() } }
  }
}

function New-TestInstaller([string]$Contents) {
  $iss = Join-Path $work 'fixture.iss'
  [IO.File]::WriteAllText($iss, $Contents, [Text.UTF8Encoding]::new($true))
  & $compiler /Q $iss
  if ($LASTEXITCODE) { throw 'Could not compile the isolated installer.' }
}

function Invoke-TestInstaller([string]$Path) {
  $process = Start-Process -FilePath $Path -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -WindowStyle Hidden -PassThru -Wait
  if ($process.ExitCode -ne 0) { throw "$Path failed: $($process.ExitCode)" }
}

try {
  $source = Get-Content -LiteralPath $InstallerScript -Raw
  if (!$source.Contains('VeloFilesRestoreExplorer(False);') -or !$source.Contains('VeloFilesRestoreExplorer(True);')) {
    throw 'Missing Explorer cleanup hooks. Build the installer with scripts/package-windows.ps1 first.'
  }
  # Extract the NSH helpers and association hooks only.
  $start = $source.IndexOf('function NshExpandEnvironmentStrings')
  $hook = $source.IndexOf('procedure CurUninstallStepChanged(')
  $guard = $source.IndexOf('if CurUninstallStep <> usUninstall then', $hook)
  if ($start -lt 0 -or $hook -le $start -or $guard -le $hook) { throw 'Unexpected NSH installer template.' }
  $code = $source.Substring($start, $guard - $start) + 'end;'
  $code = $code.Replace('Software\', "$prefix\")
  if ($code.Contains('Software\Classes') -or $code.Contains('DelTree(')) { throw 'Unisolated installer code.' }
  # Simulate a late rewrite of Win+E after the first pass. Require both passes to work.
  $probe = @"
    VeloFilesRestoreExplorer(False);
    if RegValueExists(HKEY_CURRENT_USER, '$prefix', 'RetryProbe') and not RegValueExists(HKEY_CURRENT_USER, '$classes\$($keys[3])', '') then
      if RegWriteStringValue(HKEY_CURRENT_USER, '$classes\$($keys[3])', '', '"' + ExpandConstant('{app}') + '\VeloFiles.exe"') then
        RegWriteStringValue(HKEY_CURRENT_USER, '$prefix', 'RetryProbe', 'ready');
"@
  $code = $code.Replace('    VeloFilesRestoreExplorer(False);', $probe)
  $setup = @"
[Setup]
AppName=VeloFiles Test $id
DefaultDirName=$app
UsePreviousAppDir=no
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64compatible arm64
CreateUninstallRegKey=no
Compression=none
OutputDir=.
"@
  # Use the staged release payload. Omit shortcuts, app launch and any real user data paths.
  $stage = Join-Path (Split-Path -Parent (Resolve-Path -LiteralPath $InstallerScript).Path) 'VeloFiles'
  $expectedHash = (Get-FileHash -LiteralPath (Join-Path $stage 'VeloFiles.exe')).Hash
  $version = [regex]::Match($source, '(?m)^AppVersion=([^\r\n]+)').Groups[1].Value
  $current = @"
$setup
AppVersion=$version
OutputBaseFilename=current
[InstallDelete]
Type: filesandordirs; Name: "{app}\nsh"
[Files]
Source: "$stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Code]
$code
"@
  New-TestInstaller $current
  $installer = Join-Path $work 'current.exe'
  $uninstaller = Join-Path $app 'unins000.exe'
  $bundle = Join-Path $app 'nsh\app.json'

  # Model v0.4.3 without the association cleanup hook. Reproduce both a removed
  # executable and the orphan executable with a missing NSH bundle shown in #23.
  Set-Content -LiteralPath (Join-Path $work 'legacy.txt') -Value 'legacy payload'
  foreach ($leaveExe in @($false, $true)) {
    $flags = if ($leaveExe) { '; Flags: uninsneveruninstall' } else { '' }
    $legacy = @"
$setup
AppVersion=0.4.3
OutputBaseFilename=legacy
[Files]
Source: "legacy.txt"; DestDir: "{app}"; DestName: "VeloFiles.exe"$flags
Source: "legacy.txt"; DestDir: "{app}\nsh"; DestName: "app.json"
"@
    New-TestInstaller $legacy
    Invoke-TestInstaller (Join-Path $work 'legacy.exe')
    if (!(Test-Path -LiteralPath $exe) -or !(Test-Path -LiteralPath $bundle)) { throw 'Legacy install failed' }
    Initialize-TestHandlers $false
    Invoke-TestInstaller $uninstaller
    if ((Test-Path -LiteralPath $exe) -ne $leaveExe -or (Test-Path -LiteralPath $bundle) -or
        (Test-Path -LiteralPath $uninstaller)) { throw 'Legacy uninstall did not reproduce the expected state' }
    Assert-LegacyHandlers

    # No launch, settings changes or registry writes between reinstall and uninstall.
    Invoke-TestInstaller $installer
    if ((Get-FileHash -LiteralPath $exe).Hash -ne $expectedHash -or !(Test-Path -LiteralPath $bundle)) {
      throw 'Reinstall did not restore the release files in the original directory'
    }
    foreach ($notice in 'LICENSE', 'THIRD-PARTY-NOTICES.txt', 'licenses/NotoSansSC-OFL.txt') {
      if (!(Test-Path -LiteralPath (Join-Path $app $notice))) { throw "Missing $notice" }
    }
    Assert-LegacyHandlers
    Invoke-TestInstaller $uninstaller
    Assert-TestHandlers $false
    if ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath $bundle) -or
        (Test-Path -LiteralPath $uninstaller)) { throw 'Reinstalled files survived uninstall' }
    Write-Host "PASS: legacy uninstall (orphan exe = $leaveExe), same-path reinstall, uninstall and all four associations restored"
  }

  # Exercise a fresh install with third-party values and a late Win+E rewrite.
  Invoke-TestInstaller $installer
  Initialize-TestHandlers $true
  $probeKey = $user.OpenSubKey($prefix, $true)
  try { $probeKey.SetValue('RetryProbe', 'pending') } finally { $probeKey.Dispose() }
  Invoke-TestInstaller $uninstaller
  $probeKey = $user.OpenSubKey($prefix)
  try {
    if ($probeKey.GetValue('RetryProbe') -ne 'ready') { throw 'First cleanup pass or retry setup failed' }
  } finally { $probeKey.Dispose() }
  Assert-TestHandlers $true
  Write-Host 'PASS: preserved unrelated handlers, custom data and nonempty delegate, cleared late Win+E rewrite'
} finally {
  $user.DeleteSubKeyTree($prefix, $false)
  $user.Dispose()
  if ($work -eq [IO.Path]::GetFullPath((Join-Path $repoRoot ".nsh\explorer-test-$id"))) {
    Remove-Item -LiteralPath $work -Recurse -Force
  }
}
