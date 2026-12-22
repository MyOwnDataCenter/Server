param(
    [string]$Server = "",
    [string]$Ca = "",
    [string]$Token = "",
    [string]$Allow = "",
    [string]$Source = "https://raw.githubusercontent.com/MyOwnDataCenter/server",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 offers only TLS 1.0/1.1 unless told otherwise; the server and GitHub need 1.2+.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$TaskName = "OmarchyConnector"
$InstallDir = Join-Path $env:LOCALAPPDATA "omarchy-connector"
$AgentPath = Join-Path $InstallDir "agent.py"
$CaPath = Join-Path $InstallDir "server-ca.crt"
$MenuDir = Join-Path ([Environment]::GetFolderPath("Programs")) "My Own Data Center"

Write-Host ""
Write-Host "My Own Data Center connector for Windows" -ForegroundColor Cyan

if ($Uninstall) {
    Write-Host "Removing My Own Data Center connector..."
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
    try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like "*omarchy-connector*agent.py*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (Test-Path $MenuDir) { Remove-Item -Recurse -Force $MenuDir -ErrorAction SilentlyContinue }
    if (Test-Path $InstallDir) {
        Remove-Item -Recurse -Force $InstallDir -ErrorAction SilentlyContinue
    }
    Write-Host "My Own Data Center connector removed."
    if (Test-Path "HKLM:\SOFTWARE\TightVNC\Server") { Write-Host "TightVNC stays installed (it accepts connections from this PC only). Remove it in Settings > Apps if you don't use it." }
    exit 0
}

if (-not $Server -or -not $Ca -or -not $Token) {
    Write-Error "Usage: install.ps1 -Server https://<host>:7780 -Ca <sha256> -Token <code...> [-Allow terminal,desktop,manage,files]"
    exit 1
}

$Server = $Server.TrimEnd("/")
$Source = $Source.TrimEnd("/")
$ExpectedCa = ($Ca -replace "[^0-9a-fA-F]", "").ToLowerInvariant()
if ($ExpectedCa.Length -ne 64) {
    Write-Error "Invalid -Ca SHA-256 fingerprint"
    exit 1
}

function Find-Python {
    foreach ($cand in @("python", "python3", "py")) {
        foreach ($cmd in @(Get-Command $cand -All -ErrorAction SilentlyContinue)) {
            if (-not $cmd.Source -or $cmd.Source -like "*\WindowsApps\*") { continue }
            $ver = & $cmd.Source -c "import sys; print(sys.version_info >= (3, 8))" 2>$null
            if ($ver -eq "True") { return $cmd.Source }
        }
    }
    return $null
}
Write-Host "Looking for Python 3.8 or newer ..."
$Python = Find-Python
if (-not $Python -and (Get-Command winget -ErrorAction SilentlyContinue)) {
    $answer = Read-Host "The connector needs Python, which isn't on this PC. Install Python 3.12 now? [Y/n]"
    if ($answer -notmatch "^(n|no)$") {
        winget install --id Python.Python.3.12 -e --scope user --silent --accept-package-agreements --accept-source-agreements
        $env:Path = [Environment]::GetEnvironmentVariable("Path", "User") + ";" + [Environment]::GetEnvironmentVariable("Path", "Machine")
        $Python = Find-Python
    }
}
if (-not $Python) {
    Write-Error "Python 3.8+ is required. Install it from https://www.python.org or with: winget install Python.Python.3.12, then run this command again."
    exit 1
}
Write-Host "Using $Python"

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$CaUrl = "$Server/api/tls/ca.crt"
Write-Host "Fetching server certificate from $CaUrl ..."

$CaFile = Join-Path $InstallDir "server-ca.download"
$CaFetch = "import ssl,sys,urllib.request as u; open(sys.argv[2],'wb').write(u.build_opener(u.ProxyHandler({}),u.HTTPSHandler(context=ssl._create_unverified_context())).open(sys.argv[1],timeout=30).read())"
& $Python -c $CaFetch $CaUrl $CaFile
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $CaFile)) {
    Write-Error "Couldn't get the server certificate from $CaUrl"
    exit 1
}
$CaBytes = [System.IO.File]::ReadAllBytes($CaFile)
Remove-Item -Force $CaFile -ErrorAction SilentlyContinue

$CaPem = [System.Text.Encoding]::UTF8.GetString($CaBytes)
$PemMatch = [regex]::Match($CaPem, "-----BEGIN CERTIFICATE-----(.*?)-----END CERTIFICATE-----", [System.Text.RegularExpressions.RegexOptions]::Singleline)
if (-not $PemMatch.Success) {
    Write-Error "Downloaded server CA is not a valid PEM certificate"
    exit 1
}
$DerBytes = [System.Convert]::FromBase64String(($PemMatch.Groups[1].Value -replace "\s+", ""))
$sha = [System.Security.Cryptography.SHA256]::Create()
$ActualCa = ([System.BitConverter]::ToString($sha.ComputeHash($DerBytes)) -replace "-", "").ToLowerInvariant()
if ($ActualCa -ne $ExpectedCa) {
    Write-Error "Server certificate fingerprint mismatch! Expected $ExpectedCa, got $ActualCa"
    exit 1
}
[System.IO.File]::WriteAllBytes($CaPath, $CaBytes)

if ($Source -match "/api/connector$") {

    $AgentUrl = "$Source/agent.py"
    $FetchPath = Join-Path $InstallDir "fetch.py"
    $Fetch = @'
import ssl, sys, urllib.request
ctx = ssl.create_default_context(cafile=sys.argv[2])
ctx.check_hostname = False
strict = getattr(ssl, 'VERIFY_X509_STRICT', 0)
if strict:
    ctx.verify_flags &= ~strict
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ctx))
try:
    with opener.open(sys.argv[1], timeout=60) as r:
        data = r.read()
except Exception as e:
    sys.exit("Couldn't download the connector from %s: %s" % (sys.argv[1], getattr(e, 'reason', e)))
with open(sys.argv[3], 'wb') as f:
    f.write(data)
'@
    Set-Content -Path $FetchPath -Value $Fetch -Encoding ASCII
    Write-Host "Downloading connector from $AgentUrl ..."
    & $Python $FetchPath $AgentUrl $CaPath $AgentPath
    $FetchExit = $LASTEXITCODE
    Remove-Item -Force $FetchPath -ErrorAction SilentlyContinue
    if ($FetchExit -ne 0) {
        Write-Error "Downloading the connector failed (exit $FetchExit)"
        exit 1
    }
} else {
    $AgentUrl = "$Source/main/connector/agent.py"
    Write-Host "Downloading connector from $AgentUrl ..."
    Invoke-WebRequest -Uri $AgentUrl -OutFile $AgentPath -UseBasicParsing
}
& $Python -c "import ast, sys; ast.parse(open(sys.argv[1], 'rb').read())" $AgentPath
if ($LASTEXITCODE -ne 0) {
    Remove-Item -Force $AgentPath -ErrorAction SilentlyContinue
    Write-Error "Downloaded connector script failed syntax verification"
    exit 1
}

$WantsDesktop = (-not $Allow) -or (($Allow -split ",") -contains "desktop")

$TvncVersions = @("2.8.91", "2.8.88")
function Get-TightVnc {
    foreach ($root in "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall") {
        foreach ($k in @(Get-ChildItem $root -ErrorAction SilentlyContinue)) {
            $p = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue
            if ($p.DisplayName -like "TightVNC*") { return [pscustomobject]@{Version = [string]$p.DisplayVersion; Code = $k.PSChildName} }
        }
    }
    return $null
}
$Tvnc = if ($WantsDesktop) { Get-TightVnc } else { $null }
$TvncNewer = $Tvnc -and ($Tvnc.Version -match "^([3-9]|\d\d)\.")
if ($WantsDesktop -and ($TvncNewer -or -not (Test-Path "HKLM:\SOFTWARE\TightVNC\Server"))) {
    Write-Host ""
    Write-Host "Remote desktop works without anything else: the connector shares this screen itself."
    Write-Host "Optional: TightVNC 2.8, a free screen sharing program, also shows the Windows sign-in screen and administrator prompts."
    Write-Host "It would accept connections from this PC only; the connector signs in to it."
    if ($TvncNewer) {
        Write-Host "TightVNC $($Tvnc.Version) is on this PC. The connector can't use TightVNC 3 or later, so this would replace it with TightVNC 2.8." -ForegroundColor Yellow
    }
    $answer = Read-Host "Install TightVNC 2.8 for remote desktop as well? Windows asks for permission once [y/N]"
    if ($answer -match "^(y|yes)$") {
        $Bits = if ([Environment]::Is64BitOperatingSystem) { "64bit" } else { "32bit" }
        $Msi = Join-Path $InstallDir "tightvnc-setup.msi"
        $TvncFetch = "import sys,urllib.request as u; open(sys.argv[2],'wb').write(u.urlopen(sys.argv[1],timeout=120).read())"
        $Got = $null
        foreach ($v in $TvncVersions) {
            $url = "https://www.tightvnc.com/download/$v/tightvnc-$v-gpl-setup-$Bits.msi"
            Write-Host "Downloading TightVNC $v ..."
            & $Python -c $TvncFetch $url $Msi 2>$null
            if ($LASTEXITCODE -eq 0 -and (Test-Path $Msi) -and (Get-Item $Msi).Length -gt 500KB) { $Got = $v; break }
        }
        $Sig = if ($Got) { Get-AuthenticodeSignature -FilePath $Msi } else { $null }
        if (-not $Got) {
            Write-Warning "TightVNC couldn't be downloaded from tightvnc.com. Everything else still works. Install TightVNC 2.8 from https://www.tightvnc.com/download.php, then run this command again."
        } elseif ($Sig.Status -ne "Valid" -or $Sig.SignerCertificate.Subject -notmatch "GlavSoft") {
            Remove-Item -Force $Msi -ErrorAction SilentlyContinue
            Write-Warning "The TightVNC download isn't signed by GlavSoft (its maker), so it wasn't installed. Everything else still works."
        } else {
            $SetupLog = Join-Path $InstallDir "tightvnc-setup.log"
            $MsiLog = Join-Path $InstallDir "tightvnc-msi.log"
            Remove-Item -Force $SetupLog -ErrorAction SilentlyContinue
            $Setup = @'
$ErrorActionPreference = "Stop"
$SetupLog = '__SETUPLOG__'
try {
    $Old = '__OLDCODE__'
    if ($Old) {
        $u = Start-Process msiexec.exe -Wait -PassThru -ArgumentList "/x", $Old, "/quiet", "/norestart"
        if ($u.ExitCode -ne 0 -and $u.ExitCode -ne 3010) { throw "Removing the newer TightVNC stopped with code $($u.ExitCode)." }
    }
    $msiArgs = @("/i", ('"' + '__MSI__' + '"'), "/quiet", "/norestart", "ADDLOCAL=Server", "SERVER_REGISTER_AS_SERVICE=1", "SERVER_ADD_FIREWALL_EXCEPTION=0", "SERVER_ALLOW_SAS=1",
        "SET_LOOPBACKONLY=1", "VALUE_OF_LOOPBACKONLY=1", "SET_ALLOWLOOPBACK=1", "VALUE_OF_ALLOWLOOPBACK=1",
        "SET_ACCEPTHTTPCONNECTIONS=1", "VALUE_OF_ACCEPTHTTPCONNECTIONS=0", "SET_USEVNCAUTHENTICATION=1", "VALUE_OF_USEVNCAUTHENTICATION=1",
        "/l*v", ('"' + '__MSILOG__' + '"'))
    $p = Start-Process msiexec.exe -Wait -PassThru -ArgumentList $msiArgs
    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw ("The TightVNC installer stopped with code $($p.ExitCode). Details: " + '__MSILOG__') }
    $Key = "HKLM:\SOFTWARE\TightVNC\Server"
    if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
    function New-Password {
        $chars = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        $bytes = New-Object byte[] 8
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
    }
    function Get-Obscured([string]$text) {
        $des = [Security.Cryptography.DES]::Create()
        $des.Mode = [Security.Cryptography.CipherMode]::ECB
        $des.Padding = [Security.Cryptography.PaddingMode]::None
        $des.Key = [byte[]](0xe8, 0x4a, 0xd6, 0x60, 0xc4, 0x72, 0x1a, 0xe0)
        $plain = New-Object byte[] 8
        $t = [Text.Encoding]::ASCII.GetBytes($text)
        [Array]::Copy($t, $plain, [Math]::Min(8, $t.Length))
        $des.CreateEncryptor().TransformFinalBlock($plain, 0, 8)
    }
    Set-ItemProperty -Path $Key -Name Password -Type Binary -Value (Get-Obscured (New-Password))
    Set-ItemProperty -Path $Key -Name ControlPassword -Type Binary -Value (Get-Obscured (New-Password))
    foreach ($n in "UseVncAuthentication", "UseControlAuthentication", "LoopbackOnly", "AllowLoopback", "AcceptRfbConnections") { Set-ItemProperty -Path $Key -Name $n -Type DWord -Value 1 }
    Set-ItemProperty -Path $Key -Name AcceptHttpConnections -Type DWord -Value 0
    Restart-Service -Name tvnserver -ErrorAction SilentlyContinue
    Start-Service -Name tvnserver
    Set-Content -Path $SetupLog -Value "ok"
} catch {
    Set-Content -Path $SetupLog -Value $_.Exception.Message
    exit 1
}
'@

            $q = { param($v) $v.Replace("'", "''") }
            $Setup = $Setup.Replace("__SETUPLOG__", (& $q $SetupLog)).Replace("__MSILOG__", (& $q $MsiLog)).Replace("__MSI__", (& $q $Msi)).Replace("__OLDCODE__", $(if ($TvncNewer) { & $q $Tvnc.Code } else { "" }))
            $Encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Setup))
            Write-Host "Installing TightVNC $Got (Windows asks for permission) ..."
            try {
                $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $Encoded
                $why = if (Test-Path $SetupLog) { (Get-Content -Raw $SetupLog).Trim() } else { "" }
                if ($p.ExitCode -eq 0 -and $why -eq "ok" -and (Test-Path "HKLM:\SOFTWARE\TightVNC\Server")) {
                    Write-Host "TightVNC $Got is installed and accepts connections from this PC only."
                } else {
                    if (-not $why) { $why = "exit $($p.ExitCode)" }
                    Write-Warning "TightVNC wasn't set up: $why Everything else still works; run this command again to try remote desktop later."
                }
            } catch {
                Write-Warning "TightVNC wasn't installed (permission wasn't given). Everything else still works; run this command again to try remote desktop later."
            } finally {
                Remove-Item -Force $Msi, $SetupLog -ErrorAction SilentlyContinue
            }
        }
    }
}

try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
try { Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like "*omarchy-connector*agent.py*" -and $_.CommandLine -notlike "*enroll*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } } catch {}

Write-Host "Joining $Server ..."
$EnrollArgs = @($AgentPath, "enroll", $Server, $Token)
if ($Allow) { $EnrollArgs += $Allow }
& $Python @EnrollArgs
$EnrollExit = $LASTEXITCODE
if ($EnrollExit -ne 0) {

    $u = [Uri]$Server
    $open = $false
    try {
        $tcp = New-Object System.Net.Sockets.TcpClient
        $open = $tcp.ConnectAsync($u.Host, $u.Port).Wait(5000) -and $tcp.Connected
        $tcp.Close()
    } catch {}
    if ($open) {
        Write-Host "This PC reaches $($u.Host) on port $($u.Port), so the network is fine; the message above says what the server answered." -ForegroundColor Yellow
    } else {
        Write-Host "This PC can't open $($u.Host) port $($u.Port). Check this PC is on the same network as the server (or on your tailnet), and pick another address in Add a computer if it has more than one." -ForegroundColor Yellow
    }
    Write-Error "Joining failed (exit $EnrollExit)"
    exit $EnrollExit
}

try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue } catch {}

$PythonW = $Python -replace "(?i)python(\d+(?:\.\d+)?)?\.exe$", "pythonw.exe"
if ($PythonW -eq $Python) { $PythonW = $Python -replace "(?i)py\.exe$", "pyw.exe" }
$Exe = if (Test-Path $PythonW) { $PythonW } else { $Python }
$Action = New-ScheduledTaskAction -Execute $Exe -Argument "`"$AgentPath`"" -WorkingDirectory $InstallDir
$AtLogOn = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -DontStopOnIdleEnd -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger @($AtLogOn, $Every) -Settings $Settings -Description "My Own Data Center connector. Turn it off or on from the Start menu (My Own Data Center)." | Out-Null
Start-ScheduledTask -TaskName $TaskName

$OffScript = @'
$t = "OmarchyConnector"
Disable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null
Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like "*omarchy-connector*agent.py*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Add-Type -AssemblyName PresentationFramework
[System.Windows.MessageBox]::Show("The My Own Data Center connector is off. It stays off until you turn it on again from the Start menu.", "My Own Data Center") | Out-Null
'@
$OnScript = @'
$t = "OmarchyConnector"
Enable-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue | Out-Null
Start-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
Add-Type -AssemblyName PresentationFramework
[System.Windows.MessageBox]::Show("The My Own Data Center connector is on. It starts with Windows and reconnects by itself until you turn it off.", "My Own Data Center") | Out-Null
'@
$OffPath = Join-Path $InstallDir "turn-off.ps1"
$OnPath = Join-Path $InstallDir "turn-on.ps1"
Set-Content -Path $OffPath -Value $OffScript -Encoding UTF8
Set-Content -Path $OnPath -Value $OnScript -Encoding UTF8
try {
    New-Item -ItemType Directory -Force -Path $MenuDir | Out-Null
    $Shell = New-Object -ComObject WScript.Shell
    foreach ($item in @(@("My Own Data Center connector - Turn off", $OffPath), @("My Own Data Center connector - Turn on", $OnPath))) {
        $lnk = $Shell.CreateShortcut((Join-Path $MenuDir "$($item[0]).lnk"))
        $lnk.TargetPath = "powershell.exe"
        $lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($item[1])`""
        $lnk.WorkingDirectory = $InstallDir
        $lnk.Save()
    }
} catch {
    Write-Warning "The Start menu items weren't made ($($_.Exception.Message)). To turn it off: Disable-ScheduledTask $TaskName; Stop-ScheduledTask $TaskName"
}

Write-Host ""
Write-Host "Joined. The connector is on, and stays on: it starts when you sign in and reconnects by itself." -ForegroundColor Green
Write-Host "To turn it off (or on again), open the Start menu: My Own Data Center connector - Turn off / Turn on."
