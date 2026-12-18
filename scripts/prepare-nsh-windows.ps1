# Apply the VeloFiles OLE adapter to a private copy. Never edit Cargo's registry.
$ErrorActionPreference = "Stop"
$root = Split-Path $PSScriptRoot
$patch = Join-Path $PSScriptRoot 'nsh-windows-drop.patch'
$name = 'nsh-platform-windows-0.10.0'
$sum = 'aa9c034ca5fdfe3f6316ee28d6ccb55c71decd9761be2630b4ca78aba1452420'
$dir = Join-Path $root ".nsh\$name"
$config = Join-Path $root '.cargo\config.toml'
$setting = 'patch.crates-io.nsh-platform-windows.path = ".nsh/' + $name + '"'
if ((Test-Path $config) -and ($setting -notin (Get-Content -LiteralPath $config))) {
  throw "Existing Cargo configuration left intact. Merge this top-level setting into the config before packaging. $setting"
}
$stamp = Join-Path $dir '.velofiles-patch'
$hash = (Get-FileHash -LiteralPath $patch).Hash
if (!(Test-Path $stamp) -or ([IO.File]::ReadAllText($stamp) -ne $hash)) {
  $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $HOME '.cargo' }
  $archive = Get-ChildItem "$cargoHome\registry\cache\*\$name.crate" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
  New-Item -ItemType Directory -Path "$root\.nsh" -Force | Out-Null
  if (!$archive) {
    $archive = Join-Path $root ".nsh\$name.crate"
    Invoke-WebRequest "https://static.crates.io/crates/nsh-platform-windows/$name.crate" -OutFile $archive
  }
  if ((Get-FileHash -LiteralPath $archive).Hash -ne $sum) { throw 'Unexpected NSH archive checksum' }
  & tar.exe -xf $archive -C "$root\.nsh"
  if ($LASTEXITCODE) { throw 'Could not unpack NSH platform' }
  Push-Location $root
  try {
    & git apply --no-index --directory=".nsh/$name" --ignore-space-change $patch
    if ($LASTEXITCODE -or !([IO.File]::ReadAllText("$dir\src\file_drop.rs").Contains('application/x-velofiles-move'))) {
      throw 'NSH OLE adapter was not applied'
    }
    [IO.File]::WriteAllText($stamp, $hash)
  } finally { Pop-Location }
}
if (!(Test-Path $config)) {
  New-Item -ItemType Directory -Path "$root\.cargo" -Force | Out-Null
  [IO.File]::WriteAllText($config, $setting)
}
