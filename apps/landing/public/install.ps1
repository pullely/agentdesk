# Install the desky CLI on Windows:
#
#   irm https://desky.work/install.ps1 | iex
#
# Settings (environment variables):
#   DESKY_VERSION      a version such as 0.1.0 (default: the latest release)
#   DESKY_INSTALL_DIR  where to put desky.exe (default: %LOCALAPPDATA%\Programs\desky)
#
# It downloads the release archive from GitHub (github.com/pullely/agentdesk),
# checks it against the release's SHA256SUMS, installs desky.exe and adds its
# folder to your user PATH.
$ErrorActionPreference = 'Stop'

$repo = 'pullely/agentdesk'
$version = if ($env:DESKY_VERSION) { $env:DESKY_VERSION } else { 'latest' }
$dir = if ($env:DESKY_INSTALL_DIR) { $env:DESKY_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\desky' }

$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
if ($arch -ne 'X64' -and $arch -ne 'Arm64') { throw "unsupported processor: $arch" }
# Windows on Arm runs the x64 build.
$target = 'x86_64-pc-windows-msvc'
$archive = "desky-$target.zip"

if ($version -eq 'latest') { $base = "https://github.com/$repo/releases/latest/download" }
elseif ($version.StartsWith('desky-cli-v')) { $base = "https://github.com/$repo/releases/download/$version" }
elseif ($version.StartsWith('v')) { $base = "https://github.com/$repo/releases/download/desky-cli-$version" }
else { $base = "https://github.com/$repo/releases/download/desky-cli-v$version" }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("desky-" + [System.Guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Write-Host "Downloading desky ($version) for $target..."
  Invoke-WebRequest -UseBasicParsing -Uri "$base/$archive" -OutFile (Join-Path $tmp $archive)
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')
    $line = Get-Content (Join-Path $tmp 'SHA256SUMS') | Where-Object { $_ -match " $([regex]::Escape($archive))$" } | Select-Object -First 1
    if ($line) {
      $expected = ($line -split '\s+')[0].ToLower()
      $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $archive)).Hash.ToLower()
      if ($expected -ne $actual) { throw "checksum mismatch for $archive; nothing was installed" }
      Write-Host 'Checksum verified.'
    }
  } catch [System.Net.WebException] { }

  Expand-Archive -Path (Join-Path $tmp $archive) -DestinationPath $tmp -Force
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Copy-Item (Join-Path $tmp 'desky.exe') (Join-Path $dir 'desky.exe') -Force

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (-not (($userPath -split ';') -contains $dir)) {
    [Environment]::SetEnvironmentVariable('Path', (($userPath, $dir) -join ';').Trim(';'), 'User')
    $env:Path = "$env:Path;$dir"
    Write-Host "Added $dir to your PATH (open a new terminal to use it everywhere)."
  }
  & (Join-Path $dir 'desky.exe') --version
  Write-Host ''
  Write-Host 'Next: desky login'
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
