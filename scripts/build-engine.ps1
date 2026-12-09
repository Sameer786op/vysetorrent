# Packs the torrent engine (engine/vt_engine.py + libtorrent) into resources/engine/vt-engine.exe
# with PyInstaller, so the installed app needs no Python. Run: npm run engine
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$py = Join-Path $root "engine\.venv\Scripts\python.exe"
$work = Join-Path $root "engine\build"
$dist = Join-Path $root "engine\dist"
$target = Join-Path $root "resources\engine"

if (-not (Test-Path $py)) { throw "No engine venv at $py (see README: Building from source)." }

foreach ($d in @($work, $dist, $target)) {
  if (Test-Path $d) { Remove-Item -Recurse -Force $d }
}

# a console program: the app talks to it over stdin/stdout and starts it hidden
& $py -m PyInstaller --noconfirm --clean --onedir --console `
  --name vt-engine `
  --distpath $dist --workpath $work --specpath $work `
  --collect-binaries libtorrent `
  --exclude-module tkinter --exclude-module unittest --exclude-module pydoc `
  (Join-Path $root "engine\vt_engine.py")
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed ($LASTEXITCODE)" }

New-Item -ItemType Directory -Force (Split-Path $target) | Out-Null
Move-Item (Join-Path $dist "vt-engine") $target

# quick check: the packed engine starts, says it's ready and quits when asked
$exe = Join-Path $target "vt-engine.exe"
$state = Join-Path $work "smoke-state"
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.Arguments = "--state `"$state`" --local-only"
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$p = [System.Diagnostics.Process]::Start($psi)
$ready = $p.StandardOutput.ReadLine()
$p.StandardInput.WriteLine('{"cmd":"quit","req":1}')
$p.StandardInput.Close()
if (-not $p.WaitForExit(20000)) { $p.Kill(); throw "packed engine didn't quit" }
if ($ready -notmatch '"type":"ready"') { throw "packed engine didn't start: $ready $($p.StandardError.ReadToEnd())" }
Remove-Item -Recurse -Force $state -ErrorAction SilentlyContinue
$size = (Get-ChildItem -Recurse $target | Measure-Object Length -Sum).Sum / 1MB
Write-Host ("engine packed: {0} ({1:N1} MB), {2}" -f $exe, $size, $ready)
