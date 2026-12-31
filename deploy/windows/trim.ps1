<#
  Takes out of the Windows COPY what a player's PC doesn't need: the builder's tools, programs nobody uses, and the
  parts of Windows that write to the disk by themselves (every write costs a piece of the player's 25 GB).

  Runs as SYSTEM inside the PC "windows-shared-build" and refuses to run anywhere else: the original is never touched.
  -Part 1  programs, apps, services, settings      (then restart the PC)
  -Part 2  what can only go after the restart, and the leftovers
  Progress is in C:\Windows\Temp\np-trim.log; the last line says FINISHED.
#>
param([ValidateSet(1, 2)][int]$Part = 1)
$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'

# The copy's disk is exactly 256 GiB; the original's is 2 MB smaller.
if ((Get-Disk -Number 0).Size -ne 274877906944) { throw 'This is not the copy. Nothing was changed.' }

$Log = 'C:\Windows\Temp\np-trim.log'
function Say($text) { ('{0:HH:mm:ss} {1}' -f (Get-Date), $text) | Out-File $Log -Append -Encoding utf8 }
function Get-Free { [math]::Round((Get-PSDrive C).Free / 1GB, 1) }
function Step($name, [scriptblock]$do) {
    $free = Get-Free; $t = Get-Date
    try { & $do | Out-Null; $end = 'ok' } catch { $end = "FAILED: $($_.Exception.Message)" }
    Say ('{0} | {1} | {2} s | {3:N1} GB' -f $name, $end, [int]((Get-Date) - $t).TotalSeconds, ((Get-Free) - $free))
}
function Run($exe, [string]$arguments, [int]$minutes = 20) {
    if (-not (Test-Path -LiteralPath $exe)) { return }
    $p = Start-Process -FilePath $exe -ArgumentList $arguments -PassThru -WindowStyle Hidden
    $null = $p.Handle
    if (-not $p.WaitForExit($minutes * 60000)) { Stop-Process -Id $p.Id -Force; throw "$exe took longer than $minutes minutes" }
    if (@(0, 3010, 1605, 1614, 1641) -notcontains $p.ExitCode) { throw "$exe ended with $($p.ExitCode)" }
}
function Remove-Folder([string[]]$paths) {
    foreach ($p in $paths) {
        if (-not (Test-Path -LiteralPath $p)) { continue }
        Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $p) {
            & takeown.exe /f $p /r /d y 2>&1 | Out-Null; & icacls.exe $p /grant '*S-1-5-18:F' /t /c /q 2>&1 | Out-Null
            Remove-Item -LiteralPath $p -Recurse -Force
        }
    }
}
function Set-Value($key, $name, $value, $type = 'DWord') {
    if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
    New-ItemProperty -LiteralPath $key -Name $name -Value $value -PropertyType $type -Force | Out-Null
}
function Get-Products { Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object DisplayName }

Say "PART $Part starts, free $(Get-Free) GB"

if ($Part -eq 1) {
    Step 'tasks of the builder and of programs that go' {
        Get-ScheduledTask | Where-Object { $_.TaskName -match '^(NimbusDisplaySetup|NimbusLaunchTest|NimbusPlay-NimbusSdkBuild|Nimbuz - Primary Display|nWizard_.*|MicrosoftEdgeUpdateTaskMachine.*|SoftLandingCreativeManagementTask|Ubisoft Connect Background Update)$' } | Unregister-ScheduledTask -Confirm:$false
    }
    Step 'builder folders' {
        Get-CimInstance Win32_Process | Where-Object { "$($_.ExecutablePath) $($_.CommandLine)" -match 'C:\\nimbus-(sdk|launch-test)\\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Remove-Folder 'C:\nimbus-sdk', 'C:\nimbus-launch-test', 'C:\Intel', 'C:\Program Files\Nimbuz\StreamHost\1.2.4'
        Remove-Item 'C:\Program Files\Nimbuz\Seat\*.old' -Force -ErrorAction SilentlyContinue
    }
    # A tool that fakes the activation of Windows. It has no place on a PC that is given to other people.
    Step 'KMSpico' { Remove-Folder 'C:\Program Files\KMSpico', 'C:\Windows\SECOH-QAD.exe', 'C:\Windows\SECOH-QAD.dll' }

    $vs = 'C:\Program Files (x86)\Microsoft Visual Studio'
    Step 'Visual Studio' { Run "$vs\Installer\setup.exe" "uninstall --installPath `"$vs\2022\BuildTools`" --quiet --norestart --force" 40 }
    Step 'Visual Studio installer' { Run "$vs\Installer\InstallCleanup.exe" '-f' 5 }
    Step 'Windows SDK' {
        Get-Products | Where-Object { $_.QuietUninstallString -match 'winsdksetup\.exe' } | ForEach-Object { if ($_.QuietUninstallString -match '^"([^"]+)"') { Run $Matches[1] '/uninstall /quiet /norestart' 40 } }
    }
    $msi = '^(vs_|VS |vcpp_crt|Windows SDK|WinRT Intellisense|Windows (Desktop|IoT|Mobile|Team) Extension|SDK ARM64|Universal (CRT|General MIDI)|WinAppDeploy|Windows App Certification|MSI Development|Kits Configuration|Application Verifier|CMake|DiagnosticsHub|Microsoft Visual Studio|GStreamer 1\.0 \(Development|Windows PC Health|Spice Agent|Microsoft Visual C\+\+ 2022 X(64|86) Debug)'
    Get-Products | Where-Object { $_.DisplayName -match $msi -and $_.PSChildName -match '^\{[0-9A-Fa-f-]{36}\}$' } | ForEach-Object {
        $id = $_.PSChildName; Step $_.DisplayName { Run 'C:\Windows\System32\msiexec.exe' "/x $id /qn /norestart" 10 }
    }
    Step 'Sunshine' {
        Stop-Service SunshineService -Force -ErrorAction SilentlyContinue
        Run 'C:\Program Files\Sunshine\Uninstall.exe' '/S _?=C:\Program Files\Sunshine' 5
        Get-Process sunshine, sunshinesvc -ErrorAction SilentlyContinue | Stop-Process -Force
        if (Get-Service SunshineService -ErrorAction SilentlyContinue) { & sc.exe delete SunshineService }
        Remove-Folder 'C:\Program Files\Sunshine'
    }
    Step '7-Zip' { Run 'C:\Program Files\7-Zip\Uninstall.exe' '/S' 3; Start-Sleep 5; Remove-Folder 'C:\Program Files\7-Zip' }
    Step 'Revision Tool' { Run 'C:\Program Files\Revision Tool\unins000.exe' '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' 3; Start-Sleep 5; Remove-Folder 'C:\Program Files\Revision Tool' }
    Step 'other tools' {
        Remove-Folder 'C:\ProgramData\chocolatey', 'C:\Program Files (x86)\WindowsInstallationAssistant', 'C:\Program Files\NVIDIA GPU Computing Toolkit', $vs, 'C:\Program Files (x86)\Windows Kits', 'C:\Program Files\Microsoft Visual Studio', 'C:\Program Files\CMake', 'C:\Program Files\Application Verifier', 'C:\Program Files (x86)\Application Verifier', 'C:\Program Files (x86)\Microsoft SDKs', 'C:\Program Files\Spice Agent', 'C:\ProgramData\Microsoft\VisualStudio'
        [Environment]::SetEnvironmentVariable('ChocolateyInstall', $null, 'Machine')
        $keep = [Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';' | Where-Object { $_ -and $_ -notmatch 'chocolatey|Sunshine|CMake|Visual Studio|Windows Kits' }
        [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'Machine')
        Get-Products | Where-Object DisplayName -eq 'Windows 11 Installation Assistant' | ForEach-Object { Remove-Item -LiteralPath $_.PSPath -Recurse -Force }
    }

    $apps = 'Microsoft.GamingApp', 'Microsoft.XboxApp', 'Microsoft.XboxGameOverlay', 'Microsoft.XboxGamingOverlay', 'Microsoft.Edge.GameAssist', 'Microsoft.WindowsStore', 'Microsoft.StorePurchaseApp', 'Microsoft.WindowsTerminal', 'Microsoft.WindowsNotepad', 'Microsoft.WindowsCalculator', 'Microsoft.Paint', 'Microsoft.SecHealthUI', 'Microsoft.ApplicationCompatibilityEnhancements', 'NVIDIACorp.NVIDIAControlPanel'
    foreach ($a in $apps) {
        Step "app $a" {
            Get-AppxProvisionedPackage -Online | Where-Object DisplayName -eq $a | Remove-AppxProvisionedPackage -Online -AllUsers
            Get-AppxPackage -AllUsers -Name $a | Remove-AppxPackage -AllUsers
        }
    }

    Step 'services that only write or listen' {
        foreach ($s in 'WSearch', 'SysMain', 'DiagTrack', 'dmwappushservice', 'wuauserv', 'UsoSvc', 'Spooler', 'PrintNotify', 'TermService', 'UmRdpService', 'SessionEnv', 'LanmanServer', 'WinRM', 'RemoteRegistry', 'WerSvc', 'defragsvc', 'SDRSVC', 'wbengine', 'MapsBroker', 'lfsvc', 'RetailDemo', 'WMPNetworkSvc', 'edgeupdate', 'edgeupdatem', 'MicrosoftEdgeElevationService') {
            if (Test-Path "HKLM:\SYSTEM\CurrentControlSet\Services\$s") {
                try { Set-Value "HKLM:\SYSTEM\CurrentControlSet\Services\$s" 'Start' 4 } catch { Say "  $s stays: $($_.Exception.Message)" }
                Stop-Service $s -Force -ErrorAction SilentlyContinue
            }
        }
        Set-Value 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server' 'fDenyTSConnections' 1
    }
    Step 'no updates, reports, upkeep or restore points by itself' {
        $wu = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate'
        Set-Value "$wu\AU" 'NoAutoUpdate' 1; Set-Value $wu 'DoNotConnectToWindowsUpdateInternetLocations' 1; Set-Value $wu 'DisableWindowsUpdateAccess' 1; Set-Value $wu 'ExcludeWUDriversInQualityUpdate' 1
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DriverSearching' 'SearchOrderConfig' 0
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\WindowsStore' 'AutoDownload' 2
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DeliveryOptimization' 'DODownloadMode' 0
        Set-Value 'HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting' 'Disabled' 1
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\DataCollection' 'AllowTelemetry' 0
        Set-Value 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Schedule\Maintenance' 'MaintenanceDisabled' 1
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\SystemRestore' 'DisableSR' 1
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent' 'DisableWindowsConsumerFeatures' 1
        Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\EdgeUpdate' 'UpdateDefault' 0
        Set-Value 'HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl' 'CrashDumpEnabled' 3
        Disable-ComputerRestore -Drive 'C:\' -ErrorAction SilentlyContinue
        & vssadmin.exe delete shadows /all /quiet
        & powercfg.exe /hibernate off
        & fsutil.exe behavior set disablelastaccess 1; & fsutil.exe behavior set disabledeletenotify 0
    }
    Step 'tasks of Windows that only write' {
        $paths = 'Defrag', 'Application Experience', 'Customer Experience Improvement Program', 'DiskCleanup', 'DiskDiagnostic', 'DiskFootprint', 'Maintenance', 'Servicing', 'UpdateOrchestrator', 'WindowsUpdate', 'WaaSMedic', 'SystemRestore', 'Windows Error Reporting', 'Windows Defender', 'Registry', 'Chkdsk', 'Data Integrity Scan', 'Diagnosis', 'Power Efficiency Diagnostics', 'RecoveryEnvironment', 'Feedback', 'Maps', 'MemoryDiagnostic', 'InstallService', 'LanguageComponentsInstaller', 'Flighting', 'PushToInstall', 'Printing', 'WindowsAI'
        Get-ScheduledTask | Where-Object { $t = $_; $paths | Where-Object { $t.TaskPath -like "\Microsoft\Windows\$_\*" } } | ForEach-Object {
            try { Disable-ScheduledTask -InputObject $_ | Out-Null } catch { Say "  task $($_.TaskName) stays on" }
        }
        Disable-ScheduledTask -TaskPath '\Microsoft\Windows\Shell\' -TaskName 'IndexerAutomaticMaintenance' -ErrorAction SilentlyContinue
    }
    Step 'page file: always 4 GB' {
        $c = Get-CimInstance Win32_ComputerSystem
        if ($c.AutomaticManagedPagefile) { Set-CimInstance -InputObject $c -Property @{ AutomaticManagedPagefile = $false } }
        $page = Get-CimInstance Win32_PageFileSetting
        if (-not $page) { $page = New-CimInstance Win32_PageFileSetting -Property @{ Name = 'C:\pagefile.sys' } }
        Set-CimInstance -InputObject $page -Property @{ InitialSize = [uint32]4096; MaximumSize = [uint32]4096 }
    }
    foreach ($c in 'App.StepsRecorder*', 'Browser.InternetExplorer*', 'Hello.Face*', 'MathRecognizer*', 'Microsoft.Windows.PowerShell.ISE*', 'Microsoft.Windows.Notepad.System*', 'Microsoft.Wallpapers.Extended*', 'OpenSSH.Client*', 'Print.*', 'WMIC*', 'Microsoft.Windows.Sense.Client*', 'Microsoft.Windows.Wifi.*') {
        Step "extra $c" { Get-WindowsCapability -Online -Name $c | Where-Object State -eq 'Installed' | Remove-WindowsCapability -Online }
    }
    foreach ($f in 'Printing-XPSServices-Features', 'Printing-PrintToPDFServices-Features', 'Printing-Foundation-InternetPrinting-Client', 'Microsoft-RemoteDesktopConnection', 'MSRDC-Infrastructure', 'SmbDirect') {
        Step "part $f" { if ((Get-WindowsOptionalFeature -Online -FeatureName $f).State -eq 'Enabled') { Disable-WindowsOptionalFeature -Online -FeatureName $f -NoRestart } }
    }
}

if ($Part -eq 2) {
    Step 'old versions of Windows parts' { Run 'C:\Windows\System32\Dism.exe' '/Online /Cleanup-Image /StartComponentCleanup /ResetBase /Quiet /NoRestart' 60 }
    Step 'old web view' {
        $app = 'C:\Program Files (x86)\Microsoft\EdgeWebView\Application'
        $now = (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}').pv
        if (-not (Test-Path "$app\$now\msedgewebview2.exe")) { throw "version $now isn't there" }
        Get-ChildItem $app -Directory | Where-Object { $_.Name -match '^\d+\.' -and $_.Name -ne $now } | ForEach-Object { Remove-Folder $_.FullName }
    }
    Step 'leftover files' {
        foreach ($p in 'C:\Windows\Temp\*', 'C:\Windows\SystemTemp\*', 'C:\Windows\SoftwareDistribution\Download\*', 'C:\Windows\Logs\*', 'C:\Windows\Prefetch\*', 'C:\Windows\Installer\$PatchCache$', 'C:\Windows\Minidump\*', 'C:\Windows\LiveKernelReports\*', 'C:\ProgramData\USOShared\Logs\*', 'C:\ProgramData\Microsoft\Windows\WER\*', 'C:\ProgramData\Microsoft\Search\*', 'C:\$Recycle.Bin\*', 'C:\Config.Msi', 'C:\Users\*\AppData\Local\Temp\*', 'C:\Users\*\AppData\Local\CrashDumps\*') {
            Get-Item -Path $p -Force -ErrorAction SilentlyContinue | Where-Object FullName -ne $Log | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    Step 'tell the disk what is free' { Optimize-Volume -DriveLetter C -ReTrim }
}
Say "FINISHED part $Part, free $(Get-Free) GB"
