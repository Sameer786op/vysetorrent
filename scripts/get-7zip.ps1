# Fetches 7-Zip's command line (7z.exe + 7z.dll, LGPL + unRAR restriction, see License.txt) into
# resources/7zip for the unpacker. Nothing is installed: the MSI is only opened with msiexec /a.
# Run: npm run 7zip
$ErrorActionPreference = "Stop"
$version = "2606"
$url = "https://github.com/ip7z/7zip/releases/download/26.06/7z$version-x64.msi"  # linked from 7-zip.org
$sha256 = "6dc822569e777d9a3ecd5ffcbc22b55600af87e6c5d9810a64e8566cf5a4af9f"

$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root "resources\7zip"
$tmp = Join-Path ([IO.Path]::GetTempPath()) ("vt-7zip-" + [guid]::NewGuid().ToString("n"))
$dl = Join-Path $tmp "download"
$open = Join-Path $tmp "opened"
New-Item -ItemType Directory -Force $dl, $open | Out-Null
try {
  $msi = Join-Path $dl "7z$version-x64.msi"
  Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $msi
  $got = (Get-FileHash -Algorithm SHA256 $msi).Hash.ToLower()
  if ($got -ne $sha256) { throw "7-Zip download doesn't match its SHA-256 ($got)" }
  $p = Start-Process msiexec.exe -ArgumentList @("/a", "`"$msi`"", "/qn", "TARGETDIR=`"$open`"") -Wait -PassThru
  if ($p.ExitCode -ne 0) { throw "msiexec /a failed ($($p.ExitCode))" }
  $src = Get-ChildItem -Recurse -Path $open -Filter 7z.exe | Select-Object -First 1
  if (-not $src) { throw "7z.exe not found in the MSI" }
  if (Test-Path $target) { Remove-Item -Recurse -Force $target }
  New-Item -ItemType Directory -Force $target | Out-Null
  foreach ($f in @("7z.exe", "7z.dll", "License.txt")) {
    Copy-Item (Join-Path $src.DirectoryName $f) $target
  }
  $v = & (Join-Path $target "7z.exe") i | Select-Object -First 3
  Write-Host "7-Zip ready in $target"
  $v | Where-Object { $_ } | ForEach-Object { Write-Host "  $_" }
} finally {
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
