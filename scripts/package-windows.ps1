<#
.SYNOPSIS
Builds VeloFiles for Windows with the background NTFS/ReFS indexing service bundled.

.DESCRIPTION
Builds `VeloFilesIndexService.exe` in release mode, runs `nsh package --target windows`,
copies `VeloFilesIndexService.exe` alongside `VeloFiles.exe`, refreshes `VeloFiles.zip`,
compiles the Inno Setup installer (`VeloFiles-setup.exe`) when `ISCC.exe` is available,
and generates the NSH whole-app update manifest (`latest.json`) for GitHub Releases.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
  [string]$OutDir = ".nsh\out",
  [switch]$SkipServiceBuild,
  [switch]$SkipInstaller,
  [switch]$SkipUpdateManifest,
  [string]$IsccPath = "",
  [string]$ReleaseTag = "",
  [string]$UpdateKeyPath = "",
  [string[]]$PreviousArchives = @()
)

$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$resolvedOutDir = if ([System.IO.Path]::IsPathRooted($OutDir)) {
  $OutDir
} else {
  Join-Path $repoRoot $OutDir
}

function Resolve-IsccExecutable([string]$ExplicitPath) {
  $candidates = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    $candidates.Add($ExplicitPath)
  }
  $onPath = Get-Command "ISCC.exe" -ErrorAction SilentlyContinue
  if ($null -ne $onPath) {
    $candidates.Add($onPath.Source)
  }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"))
  }
  $candidates.Add("C:\Program Files (x86)\Inno Setup 6\ISCC.exe")
  $candidates.Add("C:\Program Files\Inno Setup 6\ISCC.exe")

  foreach ($candidate in $candidates) {
    if (
      -not [string]::IsNullOrWhiteSpace($candidate) -and
      $candidate.EndsWith(".exe", [System.StringComparison]::OrdinalIgnoreCase) -and
      (Test-Path -LiteralPath $candidate -PathType Leaf)
    ) {
      return (Resolve-Path -LiteralPath $candidate).Path
    }
  }
  return $null
}

function Add-ExplorerCleanup([string]$IssPath) {
  $source = [IO.File]::ReadAllText($IssPath)
  $anchor = 'procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);'
  $guard = 'if CurUninstallStep <> usUninstall then'
  if (!$source.Contains($anchor) -or !$source.Contains($guard) -or
      !$source.Contains('function NshProgram(') -or !$source.Contains('recursesubdirs')) {
    throw "Unexpected NSH installer template in $IssPath"
  }
  $helper = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'restore-explorer.iss'))
  $hooks = @(
    'if CurUninstallStep = usUninstall then'
    '  begin'
    '    VeloFilesRestoreExplorer(False);'
    '  end;'
    '  if CurUninstallStep = usPostUninstall then'
    '  begin'
    '    VeloFilesRestoreExplorer(True);'
    '  end;'
    "  $guard"
  ) -join [Environment]::NewLine
  $source = $source.Replace($anchor, $helper + $anchor).Replace($guard, $hooks)
  [IO.File]::WriteAllText($IssPath, $source, [Text.UTF8Encoding]::new($true))
}

# The isolated installer test reuses compiler discovery.
if ($MyInvocation.InvocationName -eq '.') { return }

Push-Location $repoRoot
try {
  $cliVersion = & nsh --version
  if ($LASTEXITCODE -or $cliVersion -notmatch '^nsh 0\.10\.1(?:\s|$)') {
    Write-Warning "The Windows drag-and-drop patch targets NSH CLI 0.10.1 and may not apply with $cliVersion."
  }
  & "$PSScriptRoot/prepare-nsh-windows.ps1"
  if (-not $SkipServiceBuild) {
    Write-Host "[1/5] Building VeloFilesIndexService (release)..."
    & cargo build --release --manifest-path "ext\quick-search\Cargo.toml" --bin "VeloFilesIndexService"
    if ($LASTEXITCODE -ne 0) {
      throw "cargo build failed for VeloFilesIndexService (exit code $LASTEXITCODE)."
    }
  } else {
    Write-Host "[1/5] Skipping VeloFilesIndexService build (-SkipServiceBuild)."
  }

  $serviceSrc = Join-Path $repoRoot "ext\quick-search\target\release\VeloFilesIndexService.exe"
  if (-not (Test-Path -LiteralPath $serviceSrc -PathType Leaf)) {
    throw "Missing service binary at '$serviceSrc'. Run without -SkipServiceBuild first."
  }

  if (Test-Path -LiteralPath $resolvedOutDir -PathType Leaf) {
    throw "Output directory '$resolvedOutDir' points to an existing file."
  }
  if (Test-Path -LiteralPath $resolvedOutDir -PathType Container) {
    Remove-Item -LiteralPath $resolvedOutDir -Recurse -Force
  }

  Write-Host "[2/5] Packaging VeloFiles desktop app with nsh..."
  & nsh package --target windows -o $resolvedOutDir
  if ($LASTEXITCODE -ne 0) {
    throw "nsh package failed (exit code $LASTEXITCODE)."
  }

  $stageDir = Join-Path $resolvedOutDir "VeloFiles"
  if (-not (Test-Path -LiteralPath $stageDir -PathType Container)) {
    throw "Expected packaged directory at '$stageDir'."
  }
  $appBytes = [IO.File]::ReadAllBytes((Join-Path $stageDir 'VeloFiles.exe'))
  if (![Text.Encoding]::ASCII.GetString($appBytes).Contains('application/x-velofiles-move')) {
    throw "The Windows executable is missing the VeloFiles OLE drag-and-drop adapter."
  }

  Write-Host "[3/5] Bundling VeloFilesIndexService.exe into VeloFiles directory..."
  $bundledService = Join-Path $stageDir "VeloFilesIndexService.exe"
  Copy-Item -LiteralPath $serviceSrc -Destination $bundledService -Force

  $notices = @("LICENSE", "THIRD-PARTY-NOTICES.txt", "licenses/NotoSansSC-OFL.txt")
  New-Item -ItemType Directory -Path (Join-Path $stageDir "licenses") -Force | Out-Null
  foreach ($notice in $notices) {
    Copy-Item -LiteralPath (Join-Path $repoRoot $notice) -Destination (Join-Path $stageDir $notice) -Force
  }

  Write-Host "[4/5] Rebuilding portable ZIP with bundled service binary..."
  $zipPath = Join-Path $resolvedOutDir "VeloFiles.zip"
  if (Test-Path -LiteralPath $zipPath) {
    Remove-Item -LiteralPath $zipPath -Force
  }
  Add-Type -AssemblyName "System.IO.Compression.FileSystem"
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stageDir,
    $zipPath,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $true
  )

  $zipArchive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
  try {
    $entries = $zipArchive.Entries | ForEach-Object { $_.FullName.Replace('\', '/') }
    foreach ($required in ($notices + 'VeloFilesIndexService.exe')) {
      if ("VeloFiles/$required" -notin $entries) {
        throw "Verification failed: VeloFiles/$required missing from '$zipPath'."
      }
    }
  } finally {
    $zipArchive.Dispose()
  }

  $issPath = Join-Path $resolvedOutDir "VeloFiles.iss"
  $setupPath = Join-Path $resolvedOutDir "VeloFiles-setup.exe"
  if (-not $SkipInstaller) {
    $iscc = Resolve-IsccExecutable $IsccPath
    if ($null -ne $iscc -and (Test-Path -LiteralPath $issPath -PathType Leaf)) {
      Write-Host "[5/5] Compiling Inno Setup installer using '$iscc'..."
      Add-ExplorerCleanup $issPath
      & $iscc "/O$resolvedOutDir" $issPath
      if ($LASTEXITCODE -ne 0) {
        throw "ISCC.exe failed (exit code $LASTEXITCODE)."
      }
    } else {
      Write-Warning "Inno Setup 6 (ISCC.exe) not found or VeloFiles.iss missing; skipped installer build."
    }
  } else {
    Write-Host "[5/5] Skipping Inno Setup installer build (-SkipInstaller)."
  }

  Write-Host ""
  $manifest = Get-Content -LiteralPath (Join-Path $repoRoot "nsh.json") -Raw | ConvertFrom-Json
  $appVersion = [string]$manifest.version
  $effectiveTag = if (-not [string]::IsNullOrWhiteSpace($ReleaseTag)) {
    $ReleaseTag.Trim()
  } else {
    "v$appVersion"
  }
  $releaseDir = Join-Path $resolvedOutDir "release"
  if (Test-Path -LiteralPath $releaseDir) {
    Remove-Item -LiteralPath $releaseDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null

  $releaseAssets = New-Object System.Collections.Generic.List[string]
  # Canonical `<name>-<version>-<os>-<arch>.zip` name required by `nsh update-manifest`.
  $versionedZip = Join-Path $releaseDir "VeloFiles-${appVersion}-windows-x86_64.zip"
  Copy-Item -LiteralPath $zipPath -Destination $versionedZip -Force
  $releaseAssets.Add($versionedZip)

  if (Test-Path -LiteralPath $setupPath -PathType Leaf) {
    $versionedSetup = Join-Path $releaseDir "VeloFiles-v${appVersion}-windows-x64-setup.exe"
    Copy-Item -LiteralPath $setupPath -Destination $versionedSetup -Force
    $releaseAssets.Add($versionedSetup)
  }

  if (-not $SkipUpdateManifest -and $null -ne $manifest.updater) {
    $escapedVer = [regex]::Escape($appVersion)
    $sectionPattern = "(?ms)^##\s+\[${escapedVer}\][^\r\n]*\r?\n(.*?)(?=^##\s+\[|\z)"

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $notesPath = $null
    $changelogPath = Join-Path $repoRoot "CHANGELOG.md"
    if (Test-Path -LiteralPath $changelogPath -PathType Leaf) {
      $changelogText = Get-Content -LiteralPath $changelogPath -Raw -Encoding utf8
      $sectionMatch = [regex]::Match($changelogText, $sectionPattern)
      if ($sectionMatch.Success -and -not [string]::IsNullOrWhiteSpace($sectionMatch.Groups[1].Value)) {
        $notesPath = Join-Path $resolvedOutDir "release-notes.md"
        [System.IO.File]::WriteAllText($notesPath, $sectionMatch.Groups[1].Value.Trim(), $utf8NoBom)
      }
    }

    $zhNotesPath = $null
    $zhChangelogPath = Join-Path $repoRoot "CHANGELOG.zh-CN.md"
    if (Test-Path -LiteralPath $zhChangelogPath -PathType Leaf) {
      $zhChangelogText = Get-Content -LiteralPath $zhChangelogPath -Raw -Encoding utf8
      $zhSectionMatch = [regex]::Match($zhChangelogText, $sectionPattern)
      if ($zhSectionMatch.Success -and -not [string]::IsNullOrWhiteSpace($zhSectionMatch.Groups[1].Value)) {
        $zhNotesPath = Join-Path $resolvedOutDir "release-notes.zh.md"
        [System.IO.File]::WriteAllText($zhNotesPath, $zhSectionMatch.Groups[1].Value.Trim(), $utf8NoBom)
      }
    }

    $effectiveKeyPath = if (-not [string]::IsNullOrWhiteSpace($UpdateKeyPath)) {
      $UpdateKeyPath
    } elseif (-not [string]::IsNullOrWhiteSpace($env:NSH_UPDATE_KEY_PATH)) {
      $env:NSH_UPDATE_KEY_PATH
    } else {
      ""
    }

    $baseUrl = if ($null -ne $manifest.updater.github -and -not [string]::IsNullOrWhiteSpace([string]$manifest.updater.github)) {
      "https://github.com/$($manifest.updater.github)/releases/download/$effectiveTag"
    } else {
      ""
    }

    Write-Host "[6/6] Generating NSH update manifest (latest.json)..."
    $umArgs = New-Object System.Collections.Generic.List[string]
    $umArgs.Add("update-manifest")
    $umArgs.Add($versionedZip)
    if (-not [string]::IsNullOrWhiteSpace($baseUrl)) {
      $umArgs.Add("--base-url")
      $umArgs.Add($baseUrl)
    }
    if ($null -ne $notesPath) {
      $umArgs.Add("--notes")
      $umArgs.Add($notesPath)
      if ($null -ne $zhNotesPath) {
        $umArgs.Add("--notes")
        $umArgs.Add("zh=$zhNotesPath")
      }
    }
    if (-not [string]::IsNullOrWhiteSpace($effectiveKeyPath)) {
      $umArgs.Add("--key")
      $umArgs.Add($effectiveKeyPath)
    }
    foreach ($rawEntry in $PreviousArchives) {
      if ([string]::IsNullOrWhiteSpace($rawEntry)) { continue }
      foreach ($prevArchive in $rawEntry.Split(";", [System.StringSplitOptions]::RemoveEmptyEntries)) {
        $trimmedPrev = $prevArchive.Trim()
        if (-not [string]::IsNullOrWhiteSpace($trimmedPrev) -and (Test-Path -LiteralPath $trimmedPrev -PathType Leaf)) {
          $resolvedPrev = (Resolve-Path -LiteralPath $trimmedPrev).Path
          Write-Host "  + delta base archive: $(Split-Path -Leaf $resolvedPrev)"
          $umArgs.Add("--previous")
          $umArgs.Add($resolvedPrev)
        }
      }
    }
    $umArgs.Add("-o")
    $umArgs.Add($releaseDir)

    & nsh @umArgs
    if ($LASTEXITCODE -ne 0) {
      throw "nsh update-manifest failed (exit code $LASTEXITCODE)."
    }

    foreach ($manifestFile in @("latest.json", "latest.json.sig")) {
      $mfPath = Join-Path $releaseDir $manifestFile
      if (Test-Path -LiteralPath $mfPath -PathType Leaf) {
        $releaseAssets.Add($mfPath)
      }
    }
    foreach ($patchFile in (Get-ChildItem -LiteralPath $releaseDir -Filter "*.patch" -File -ErrorAction SilentlyContinue)) {
      $releaseAssets.Add($patchFile.FullName)
    }
    foreach ($localizedNotesFile in (Get-ChildItem -LiteralPath $releaseDir -Filter "notes.*.md" -File -ErrorAction SilentlyContinue)) {
      $releaseAssets.Add($localizedNotesFile.FullName)
    }
  }

  $checksumLines = foreach ($asset in $releaseAssets) {
    $hash = (Get-FileHash -LiteralPath $asset -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $(Split-Path -Leaf $asset)"
  }
  $checksumFile = Join-Path $releaseDir "SHA256SUMS.txt"
  Set-Content -LiteralPath $checksumFile -Value $checksumLines -Encoding ascii
  $releaseAssets.Add($checksumFile)

  Write-Host "Packaged artifacts in ${resolvedOutDir}:"
  foreach ($artifact in @(
    (Join-Path $stageDir "VeloFiles.exe"),
    $bundledService,
    $zipPath,
    $setupPath
  )) {
    if (Test-Path -LiteralPath $artifact -PathType Leaf) {
      $info = Get-Item -LiteralPath $artifact
      $mb = [math]::Round($info.Length / 1MB, 2)
      Write-Host ("  - {0} ({1} MB / {2} B)" -f $info.Name, $mb, $info.Length)
    }
  }
  Write-Host ""
  Write-Host "Versioned release assets in ${releaseDir}:"
  foreach ($asset in $releaseAssets) {
    $info = Get-Item -LiteralPath $asset
    $mb = [math]::Round($info.Length / 1MB, 2)
    Write-Host ("  - {0} ({1} MB / {2} B)" -f $info.Name, $mb, $info.Length)
  }
} finally {
  Pop-Location
}
