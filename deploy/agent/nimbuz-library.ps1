<#
.SYNOPSIS
  The game library on a rig: lists what is installed on the NVMesh games disk, and opens and closes the game of a session.

.DESCRIPTION
  Runs as SYSTEM. Nothing it does comes from a browser: orders are built by the Nimbus API from its database, and every
  part of an order is checked here against the launcher's own records on the games disk before anything is opened.
  It never reads launcher accounts, passwords, tokens or cookies, and never changes a game.

  -Action Scan       print what is installed, as one line of JSON (read-only)
  -Action Open       open a game (-Order: base64 of the API's order); returns at once. The same order twice opens it once
  -Action State      print what can be seen of the game that was opened
  -Action Close      close what Open started, and only that (-Order)
  -Action Reload     the sign-in of the store once more, with a new page (-Order). Only while nobody has signed in yet
  -Action Warm       on a free machine: Steam and Epic wait at their sign-in. Says for each of them whether it really got there
  -Action Install    run by itself from now on: scan every hour, ask the API for orders (-Api, -Secret)
  -Action Uninstall  remove the task, the settings and the folder's state again
  -Action SeatOn     lock the player's account down: NimbuzSeat.exe instead of the desktop. Holds from their next sign-in
  -Action SeatOff    give them the desktop back
  -Action Prepare    run the one-time installers of Steam games now: players have no administrator rights for them
  -Action Programs   remember every game's programs; later only those start, or what the launcher itself updated
  -Action Ready      after a fresh start: the PC's address, and the launchers' records of what is installed (-Order)
  -Action Run        what the installed task does

  Where the API can't be reached from the machine (local development), scripts/rig-link.mjs calls these actions instead.

.NOTES
  Installed in C:\Program Files\Nimbuz\Library. State in C:\ProgramData\Nimbuz\Library.
#>
[CmdletBinding()]
param(
  [ValidateSet('Scan', 'Open', 'State', 'Close', 'Clean', 'SignIns', 'Run', 'Install', 'Uninstall', 'SeatOn', 'SeatOff', 'Programs', 'Prepare', 'Warm', 'Ready', 'Reload')][string]$Action = 'Scan',
  [string]$Order = '',
  [string]$Api = '',
  [string]$Secret = '',
  [string]$Vm = $env:COMPUTERNAME,
  [string]$Serial = 'NIMBUSGAME',
  [switch]$Once,
  # State: answer when something changes (the game or the store is closed, somebody signed in), at the latest after this many seconds
  [int]$Wait = 0
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false) } catch { }

$StateDir = 'C:\ProgramData\Nimbuz\Library'
$StateFile = Join-Path $StateDir 'launch.json'
$SettingsFile = Join-Path $StateDir 'agent.json'
$OpenTask = 'Nimbuz - Open Game'
$AgentTask = 'Nimbuz - Game Library'
$SeatDir = 'C:\Program Files\Nimbuz\Seat'
$SeatExe = Join-Path $SeatDir 'NimbuzSeat.exe'
$SeatNow = 'C:\ProgramData\Nimbuz\Seat\now.txt'  # what the black screen says; players can read it, not change it
$ProgramsFile = Join-Path $StateDir 'programs.json'
$SteamFiles = @()

# Programs of each launcher. Used to tell whether it is up, and to close it again when we were the ones who opened it.
$LauncherPrograms = @{
  steam   = @('steam.exe', 'steamwebhelper.exe')
  epic    = @('EpicGamesLauncher.exe', 'EpicWebHelper.exe')
  ubisoft = @('upc.exe', 'UbisoftConnect.exe', 'UbisoftGameLauncher.exe', 'UplayWebCore.exe', 'UbisoftExtension.exe')
  ea      = @('EADesktop.exe', 'EALauncher.exe', 'EACefSubProcess.exe', 'EALocalHostSvc.exe', 'Link2EA.exe')
}
$LinkHandlers = @{ steam = 'steam'; epic = 'com.epicgames.launcher'; ubisoft = 'uplay'; ea = 'origin2'; rockstar = 'rockstar' }
# In a game's folder, but not the game
$Helpers = '\\(_CommonRedist|CommonRedist|Redist|DirectX|DXSETUP|Installers?|Prerequisites|__Installer|EasyAntiCheat\\Install)\\|\\(vc_?redist[^\\]*|dxsetup|dotnet[^\\]*|ue4?prereq[^\\]*|unins[^\\]*|cleanup|touchup|[^\\]*crash(report|pad|handler|reporter|sender)[^\\]*)\.exe$'

function Read-Text([string]$Path) { [IO.File]::ReadAllText($Path, (New-Object Text.UTF8Encoding($false))) }
function Get-Reg([string]$Key, [string]$Name) {
  $item = Get-ItemProperty -LiteralPath $Key -ErrorAction SilentlyContinue
  if ($item -and $item.PSObject.Properties[$Name]) { return [string]$item.$Name }
  return $null
}
function Get-Prop($Object, [string]$Name) { if ($Object -and $Object.PSObject.Properties[$Name]) { return $Object.$Name } return $null }
function Write-Json($Object) { ConvertTo-Json -InputObject $Object -Depth 8 -Compress }

# ── The games disk, by its serial number: its letter differs between machines ────────────────────────────────────────

# The disk is looked up by its serial number, which takes more than a second. For opening a game the drive found last time is
# enough while its name and exact size are still the same; a scan always looks properly.
$FoundFile = Join-Path $StateDir 'library.json'
function Get-Library([switch]$Quick) {
  if ($Quick -and (Test-Path -LiteralPath $FoundFile)) {
    try {
      $f = Read-Text $FoundFile | ConvertFrom-Json; $d = New-Object IO.DriveInfo ([string]$f.letter)
      if ($f.id -eq $Serial -and $d.IsReady -and $d.VolumeLabel -ceq [string]$f.label -and $d.TotalSize -eq [int64]$f.sizeBytes) { return $f }
    } catch { }
  }
  $disk = Get-CimInstance Win32_DiskDrive | Where-Object { ([string]$_.SerialNumber).Trim() -eq $Serial } | Select-Object -First 1
  if (-not $disk) { throw "No disk with the serial number $Serial is attached" }
  $letter = Get-Partition -DiskNumber $disk.Index | Where-Object { $_.DriveLetter } | Select-Object -First 1 -ExpandProperty DriveLetter
  if (-not $letter) { throw "The disk $Serial has no drive letter" }
  $volume = Get-CimInstance Win32_Volume -Filter "DriveLetter='${letter}:'"
  $found = [pscustomobject]@{
    id = $Serial; letter = [string]$letter; root = "${letter}:\"
    label = [string]$volume.Label; fileSystem = [string]$volume.FileSystem
    sizeBytes = [int64]$volume.Capacity; freeBytes = [int64]$volume.FreeSpace
  }
  try { [void][IO.Directory]::CreateDirectory($StateDir); [IO.File]::WriteAllText($FoundFile, (Write-Json $found)) } catch { }
  return $found
}

# "F:/Ubisoft/WATCH_DOGS2/" → "Ubisoft\WATCH_DOGS2"; nothing for a folder that is not on the library
function Get-Relative($Library, [string]$Path) {
  if (-not $Path) { return $null }
  $full = $Path.Replace('/', '\').TrimEnd('\')
  if (-not $full.StartsWith($Library.root, [StringComparison]::OrdinalIgnoreCase) -or $full -match '(^|\\)\.\.?(\\|$)') { return $null }
  $relative = $full.Substring($Library.root.Length).Trim('\')
  if ($relative) { return $relative }
  return $null
}
function Get-Inside($Library, [string]$Folder, [string]$File) {
  if (-not $File) { return $null }
  $full = Join-Path (Join-Path $Library.root $Folder) ($File.Replace('/', '\') -replace '^\.\\', '').TrimStart('\')
  if ((Test-Path -LiteralPath $full -PathType Leaf)) { return Get-Relative $Library $full }
  return $null
}
function Get-FolderBytes([string]$Path) {
  $sum = [int64]0
  foreach ($file in [IO.Directory]::EnumerateFiles($Path, '*', [IO.SearchOption]::AllDirectories)) { $sum += (New-Object IO.FileInfo($file)).Length }
  return $sum
}

# ── What each launcher has written down about its games ──────────────────────────────────────────────────────────────

function Get-AcfValue([string]$Text, [string]$Key) {
  $m = [regex]::Match($Text, '"' + [regex]::Escape($Key) + '"\s+"([^"]*)"')
  if ($m.Success) { return $m.Groups[1].Value }
  return $null
}

function Read-CString($Reader) {
  $bytes = New-Object Collections.Generic.List[byte]
  while (($b = $Reader.ReadByte()) -ne 0) { $bytes.Add($b) }
  return [Text.Encoding]::UTF8.GetString($bytes.ToArray())
}
function Read-Vdf($Reader, [string[]]$Names) {
  $object = @{}
  while ($true) {
    $type = $Reader.ReadByte()
    if ($type -eq 8) { break }
    $key = $Names[$Reader.ReadUInt32()]
    switch ($type) {
      0 { $object[$key] = Read-Vdf $Reader $Names }
      1 { $object[$key] = Read-CString $Reader }
      2 { $object[$key] = $Reader.ReadInt32() }
      3 { $object[$key] = $Reader.ReadSingle() }
      7 { $object[$key] = $Reader.ReadUInt64() }
      10 { $object[$key] = $Reader.ReadInt64() }
      default { throw "unknown value type $type" }
    }
  }
  return $object
}

# Steam keeps its store data in 256 files, appcache\appinfo\appinfo_xx.vdf, each with an index of the apps in it.
# App id → where its data is. Empty when it can't be read: games are still listed then, only without their main program.
function Get-SteamIndex([string]$SteamDir) {
  $index = @{}
  foreach ($file in Get-ChildItem -LiteralPath (Join-Path $SteamDir 'appcache\appinfo') -Filter 'appinfo_*.vdf' -File -ErrorAction SilentlyContinue) {
    $reader = New-Object IO.BinaryReader([IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite'))
    try {
      if ($reader.ReadUInt32() -ne 0x0756442a) { continue }
      $reader.BaseStream.Position = 16
      $apps = $reader.ReadUInt32()
      for ($i = 0; $i -lt $apps; $i++) {
        $reader.BaseStream.Position = 44 + $i * 80
        $id = [string]$reader.ReadUInt32()
        $index[$id] = [pscustomobject]@{ file = $file.FullName; offset = $reader.ReadUInt32() }
      }
    } catch { } finally { $reader.Dispose() }
  }
  return $index
}

# The programs Steam offers for a game on Windows, in Steam's order
function Get-SteamPrograms($Entry) {
  if (-not $Entry) { return }
  $reader = New-Object IO.BinaryReader([IO.File]::Open($Entry.file, 'Open', 'Read', 'ReadWrite'))
  try {
    $reader.BaseStream.Position = 20
    $indexBytes = $reader.ReadUInt32(); $nameCount = $reader.ReadUInt32(); $nameBytes = $reader.ReadUInt32()
    $reader.BaseStream.Position = 44 + $indexBytes
    $names = New-Object string[] $nameCount
    for ($n = 0; $n -lt $nameCount; $n++) { $names[$n] = Read-CString $reader }
    # a 20-byte checksum comes before the data
    $reader.BaseStream.Position = 44 + $indexBytes + $nameBytes + $Entry.offset + 20
    $launch = (Read-Vdf $reader $names)['appinfo']['config']['launch']
    if (-not $launch) { return }
    foreach ($key in $launch.Keys | Sort-Object { [int]$_ }) {
      $e = $launch[$key]; $c = if ($e['config']) { $e['config'] } else { @{} }
      if (($c['oslist'] -and $c['oslist'] -notmatch 'windows') -or ($c['betakey'] -and ",$($c['betakey'])," -notmatch ',public,')) { continue }
      [pscustomobject]@{ executable = [string]$e['executable']; arguments = [string]$e['arguments']; type = [string]$e['type'] }
    }
  } catch { } finally { $reader.Dispose() }
}

# Files that a second launcher leaves in a game's folder
function Get-Companions([string]$Folder) {
  $found = @()
  if (Test-Path -LiteralPath (Join-Path $Folder '__Installer\installerdata.xml')) { $found += 'ea' }
  foreach ($f in 'uplay_install.manifest', 'uplay_install.state', 'UbisoftConnectInstaller.exe') { if (Test-Path -LiteralPath (Join-Path $Folder $f)) { $found += 'ubisoft'; break } }
  if (Test-Path -LiteralPath (Join-Path $Folder 'title.rgl')) { $found += 'rockstar' }
  return $found
}

function Get-SteamGames($Library) {
  $steamDir = Get-Reg 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam' 'InstallPath'
  $index = if ($steamDir) { Get-SteamIndex $steamDir } else { @{} }
  $ubisoft = @(Get-UbisoftInstalls | ForEach-Object { $_.folder.ToUpperInvariant() })
  foreach ($apps in @('SteamLibrary\steamapps', 'Steam\steamapps', 'steamapps') | ForEach-Object { Join-Path $Library.root $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Container }) {
    foreach ($file in Get-ChildItem -LiteralPath $apps -Filter 'appmanifest_*.acf' -File) {
      $text = Read-Text $file.FullName
      $id = Get-AcfValue $text 'appid'; $name = Get-AcfValue $text 'name'; $dir = Get-AcfValue $text 'installdir'
      if ($id -notmatch '^\d+$' -or -not $name -or -not $dir) { throw "$($file.Name) is not complete" }
      $folder = Join-Path (Join-Path $apps 'common') $dir
      $path = Get-Relative $Library $folder
      if (-not $path) { throw "$($file.Name) points outside the library" }
      $entries = @(Get-SteamPrograms $index[$id])
      $program = $null
      foreach ($e in @($entries | Sort-Object { if ($_.type -in 'default', 'none', '') { 0 } else { 1 } })) {
        if ($e.executable -match '^[a-z0-9]+://') { continue }
        $program = Get-Inside $Library $path $e.executable
        if ($program) { break }
      }
      $needs = @(Get-Companions $folder)
      if (@($entries | Where-Object { $_.executable -match '^(steam2ea|link2ea)://' }).Count) { $needs += 'ea' }
      if (@($entries | Where-Object { $_.arguments -match 'uplay_steam_mode|upc_steam' }).Count -or $ubisoft -contains $folder.ToUpperInvariant()) { $needs += 'ubisoft' }
      $flags = [int64](Get-AcfValue $text 'StateFlags'); $bytes = [int64](Get-AcfValue $text 'SizeOnDisk')
      [ordered]@{
        launcher = 'steam'; productId = $id; title = $name; path = $path; program = $program; version = Get-AcfValue $text 'buildid'; sizeBytes = $bytes
        # 4 = fully installed. An app with an update waiting (4 + 2) can still be played
        incomplete = -not ($flags -band 4) -or $bytes -eq 0 -or -not (Test-Path -LiteralPath $folder -PathType Container)
        needs = @($needs | Sort-Object -Unique)
      }
    }
  }
}

function Get-EpicItems {
  $dir = Join-Path $env:ProgramData 'Epic\EpicGamesLauncher\Data\Manifests'
  if (-not (Test-Path -LiteralPath $dir)) { return }
  foreach ($where in $dir, (Join-Path $dir 'Pending')) {
    foreach ($file in Get-ChildItem -LiteralPath $where -Filter '*.item' -File -ErrorAction SilentlyContinue) {
      $item = Read-Text $file.FullName | ConvertFrom-Json
      $namespace = Get-Prop $item 'CatalogNamespace'; if (-not $namespace) { $namespace = Get-Prop $item 'Namespace' }
      [pscustomobject]@{
        namespace = [string]$namespace; itemId = [string](Get-Prop $item 'CatalogItemId'); appName = [string](Get-Prop $item 'AppName'); title = [string](Get-Prop $item 'DisplayName')
        folder = ([string](Get-Prop $item 'InstallLocation')).Replace('/', '\').TrimEnd('\'); executable = [string](Get-Prop $item 'LaunchExecutable')
        version = [string](Get-Prop $item 'AppVersionString'); sizeBytes = [int64](Get-Prop $item 'InstallSize'); mainApp = [string](Get-Prop $item 'MainGameAppName')
        incomplete = [bool](Get-Prop $item 'bIsIncompleteInstall') -or $where -ne $dir
      }
    }
  }
}
function Get-EpicGames($Library) {
  foreach ($i in Get-EpicItems) {
    $path = Get-Relative $Library $i.folder
    if (-not $path) { continue }
    if (-not $i.namespace -or -not $i.itemId -or -not $i.appName) { throw "Epic's record of $($i.title) is not complete" }
    [ordered]@{
      launcher = 'epic'; productId = $i.itemId; namespace = $i.namespace; appName = $i.appName; title = $i.title; path = $path; version = $i.version; sizeBytes = $i.sizeBytes
      program = Get-Inside $Library $path $i.executable; addon = [bool]($i.mainApp -and $i.mainApp -ne $i.appName); incomplete = $i.incomplete
      needs = @(Get-Companions (Join-Path $Library.root $path) | Sort-Object -Unique)
    }
  }
}

function Get-UbisoftInstalls {
  Get-ChildItem -LiteralPath 'HKLM:\SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs' -ErrorAction SilentlyContinue | ForEach-Object {
    $dir = Get-Reg $_.PSPath 'InstallDir'
    if ($_.PSChildName -match '^\d+$' -and $dir) { [pscustomobject]@{ id = $_.PSChildName; folder = $dir.Replace('/', '\').TrimEnd('\') } }
  }
}
function Get-UbisoftGames($Library, [string[]]$SteamPaths) {
  foreach ($u in Get-UbisoftInstalls) {
    $path = Get-Relative $Library $u.folder
    # bought on Steam: listed there, Ubisoft Connect is only its companion
    if (-not $path -or $SteamPaths -contains $path) { continue }
    $folder = Join-Path $Library.root $path
    if (-not (Test-Path -LiteralPath $folder -PathType Container)) { continue }
    $name = Get-Reg "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\Uplay Install $($u.id)" 'DisplayName'
    # Ubisoft Connect doesn't write down the program; the largest one in the folder is only used as information
    $exe = Get-ChildItem -LiteralPath $folder -Filter '*.exe' -File -Recurse -Depth 2 -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -notmatch '^eac|unins|crash|report|setup|redist|vc_|installer|cleanup|helper|uplay|upc|battleye|easyanticheat|updater|editor|splash|launcher|_plus' -and $_.DirectoryName -notmatch '\\(bin_plus|Support|Installer_Resources)(\\|$)' } |
      Sort-Object Length -Descending | Select-Object -First 1
    [ordered]@{
      launcher = 'ubisoft'; productId = $u.id; title = $(if ($name) { $name } else { Split-Path -Leaf $folder }); path = $path; program = $(if ($exe) { Get-Relative $Library $exe.FullName })
      sizeBytes = Get-FolderBytes $folder; incomplete = -not (Test-Path -LiteralPath (Join-Path $folder 'uplay_install.state')); needs = @()
    }
  }
}

function Read-EaInstaller([string]$Folder) {
  $file = Join-Path $Folder '__Installer\installerdata.xml'
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
  [xml]$xml = Read-Text $file
  $title = $xml.SelectSingleNode('//gameTitles/gameTitle[@locale="en_US"]'); if (-not $title) { $title = $xml.SelectSingleNode('//gameTitles/gameTitle') }
  $version = $xml.SelectSingleNode('//buildMetaData/gameVersion')
  $main = @($xml.SelectNodes('//runtime/launcher') | Where-Object { $t = $_.SelectSingleNode('trial'); -not $t -or $t.InnerText -ne '1' } | ForEach-Object { ($_.SelectSingleNode('filePath').InnerText -replace '^\[[^\]]+\]', '') })
  [pscustomobject]@{
    ids = @($xml.SelectNodes('//contentIDs/contentID') | ForEach-Object { $_.InnerText.Trim() } | Where-Object { $_ -match '^\d+$' })
    title = $(if ($title) { $title.InnerText.Trim() }); version = $(if ($version) { [string]$version.GetAttribute('version') }); program = $(if ($main.Count) { $main[0] })
  }
}
function Get-EaGames($Library) {
  # straight on the library, or together in its folder "EA"
  $dirs = @(Get-ChildItem -LiteralPath $Library.root -Directory) + @(Get-ChildItem -LiteralPath (Join-Path $Library.root 'EA') -Directory -ErrorAction SilentlyContinue)
  foreach ($dir in $dirs) {
    $ea = Read-EaInstaller $dir.FullName
    if (-not $ea) { continue }
    if (-not $ea.ids.Count -or -not $ea.title) { throw "EA's record in $($dir.Name) is not complete" }
    $path = Get-Relative $Library $dir.FullName
    $program = Get-Inside $Library $path $ea.program
    [ordered]@{ launcher = 'ea'; productId = $ea.ids[0]; title = $ea.title; path = $path; program = $program; version = $ea.version; sizeBytes = Get-FolderBytes $dir.FullName; incomplete = -not $program; needs = @() }
  }
}

# The program Windows starts for a launcher's links. Nothing when the launcher is missing or broken.
function Get-LinkHandler([string]$Launcher) {
  $command = Get-Reg "Registry::HKEY_CLASSES_ROOT\$($LinkHandlers[$Launcher])\shell\open\command" '(default)'
  if (-not $command) { return $null }
  $m = [regex]::Match($command, '^\s*(?:"([^"]+)"|(.+?\.exe))\s*(.*)$')
  if (-not $m.Success) { return $null }
  $exe = $m.Groups[1].Value + $m.Groups[2].Value
  $safe = @($env:ProgramFiles, ${env:ProgramFiles(x86)}) | Where-Object { $_ -and $exe.StartsWith("$_\", [StringComparison]::OrdinalIgnoreCase) }
  if (-not $safe -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { return $null }
  [pscustomobject]@{ exe = $exe; arguments = $m.Groups[3].Value }
}

function Invoke-Scan {
  $library = Get-Library
  $games = New-Object Collections.Generic.List[object]
  $stores = @()
  $problems = @()
  foreach ($store in 'steam', 'epic', 'ubisoft', 'ea') {
    try {
      $found = @(switch ($store) {
        'steam' { Get-SteamGames $library }
        'epic' { Get-EpicGames $library }
        'ubisoft' { Get-UbisoftGames $library @($games | Where-Object { $_.launcher -eq 'steam' } | ForEach-Object { $_.path }) }
        'ea' { Get-EaGames $library }
      })
      foreach ($g in $found) {
        # EA's anti-cheat ends a game on a virtual machine ("Unable to run in a Virtual Machine")
        $g.refusesVm = [bool]@(Get-ChildItem -LiteralPath (Join-Path $library.root $g.path) -Filter 'EAAntiCheat*' -ErrorAction SilentlyContinue).Count
        $games.Add($g)
      }
      $stores += $store
    } catch { $problems += "${store}: $($_.Exception.Message)" }
  }

  # folders nobody claims. They are reported and left alone
  $claimed = @($games | ForEach-Object { $_.path.ToUpperInvariant() })
  $containers = @('SteamLibrary', 'Steam', 'steamapps', 'EpicGames', 'Ubisoft', '$RECYCLE.BIN', 'System Volume Information')
  $places = @('SteamLibrary\steamapps\common', 'EpicGames', 'Ubisoft') | ForEach-Object { Join-Path $library.root $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Container }
  $folders = @($places | ForEach-Object { Get-ChildItem -LiteralPath $_ -Directory }) + @(Get-ChildItem -LiteralPath $library.root -Directory | Where-Object { $containers -notcontains $_.Name })
  $unclaimed = @(foreach ($f in $folders) {
    $path = Get-Relative $library $f.FullName
    if ($claimed -contains $path.ToUpperInvariant()) { continue }
    $bytes = Get-FolderBytes $f.FullName
    $why = if ($bytes -eq 0) { 'empty folder' }
      elseif (Test-Path -LiteralPath (Join-Path $f.FullName 'uplay_install.manifest')) { 'Ubisoft Connect has no record of it' }
      elseif (Test-Path -LiteralPath (Join-Path $f.FullName '.egstore')) { 'Epic has no record of it' }
      else { 'no launcher has a record of it' }
    [ordered]@{ path = $path; sizeBytes = $bytes; why = $why }
  })
  # launchers we have no links for yet: say so instead of leaving their games out silently
  foreach ($other in @(@('GOG', 'HKLM:\SOFTWARE\WOW6432Node\GOG.com\Games'), @('Battle.net', 'C:\ProgramData\Battle.net\Agent\product.db'), @('Xbox', (Join-Path $library.root 'XboxGames')))) {
    if (Test-Path -LiteralPath $other[1]) { $problems += "$($other[0]) games may be installed; they aren't supported yet" }
  }

  $works = [ordered]@{}
  foreach ($l in 'steam', 'epic', 'ubisoft', 'ea', 'rockstar') { $works[$l] = [bool](Get-LinkHandler $l) }
  [ordered]@{
    schemaVersion = 4; vm = $Vm; collectedAt = [DateTime]::UtcNow.ToString('o')
    volume = [ordered]@{ id = $library.id; letter = $library.letter; label = $library.label; fileSystem = $library.fileSystem; sizeBytes = $library.sizeBytes; freeBytes = $library.freeBytes }
    stores = @($stores); games = $games.ToArray(); unclaimed = @($unclaimed); launchers = $works; problems = @($problems)
  }
}

# ── Opening a game ───────────────────────────────────────────────────────────────────────────────────────────────────

function Read-State { if (Test-Path -LiteralPath $StateFile) { try { return Read-Text $StateFile | ConvertFrom-Json } catch { } } return $null }
function Write-State($State) {
  [void][IO.Directory]::CreateDirectory($StateDir)
  $temp = "$StateFile.tmp"
  [IO.File]::WriteAllText($temp, (Write-Json $State), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temp -Destination $StateFile -Force
}

# Who sits at the screen
function Get-Player {
  $name = (Get-CimInstance Win32_ComputerSystem).UserName
  if (-not $name) { return $null }
  [pscustomobject]@{ name = $name; sid = (New-Object Security.Principal.NTAccount($name)).Translate([Security.Principal.SecurityIdentifier]).Value }
}

# Is this program really there? One that is ending can stay in Windows' list for ever, with a single thread that waits for the others
function Test-There([int]$Id) { $p = Get-Process -Id $Id -ErrorAction SilentlyContinue; if (-not $p) { return $false }; try { return -not $p.HasExited } catch { return $true } }
function Get-Programs { @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name, ExecutablePath, CreationDate, SessionId, ThreadCount | Where-Object { $_.ThreadCount -gt 1 -or (Test-There $_.ProcessId) }) }
# Ends programs, and returns the ids of those that are still there. Epic's own services library sometimes ends the launcher within its
# first second and then hangs while ending (16 PCs on 2 January 2027). Windows doesn't stop such a program a second time, and for a
# new launcher it is in the way; but its last thread can be ended, and then it is gone
function Stop-Programs([int[]]$Ids, [int]$Wait = 1500) {
  $left = @($Ids | Where-Object { $_ }); foreach ($id in $left) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }
  foreach ($round in 1, 2) {
    $w = [Diagnostics.Stopwatch]::StartNew()
    while ($true) { $left = @($left | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }); if (-not $left.Count -or $w.ElapsedMilliseconds -ge $Wait) { break }; Start-Sleep -Milliseconds 40 }
    if (-not $left.Count -or $round -eq 2) { return $left }
    if (-not ('NimbuzEnd' -as [type])) {
      Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class NimbuzEnd { [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint a, bool i, int t); [DllImport("kernel32.dll")] static extern bool TerminateThread(IntPtr h, uint c); [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h); public static void Thread(int id) { IntPtr h = OpenThread(1, false, id); if (h != IntPtr.Zero) { TerminateThread(h, 1); CloseHandle(h); } } }'
    }
    foreach ($id in $left) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and -not (Test-There $id)) { Write-Note "$($p.ProcessName) hung while ending, since $($p.StartTime.ToString('dd.MM. HH:mm:ss')): ended for good"; foreach ($t in $p.Threads) { [NimbuzEnd]::Thread($t.Id) } } }
  }
}
# All programs of a launcher, also the ones that hang while ending
function Get-StoreIds([string]$Launcher) { @($LauncherPrograms[$Launcher] | ForEach-Object { Get-Process -Name ($_ -replace '\.exe$', '') -ErrorAction SilentlyContinue } | Where-Object { $_.SessionId -ne 0 } | ForEach-Object { [int]$_.Id }) }
function Select-Game($Programs, [string]$Folder) {
  $root = $Folder.TrimEnd('\') + '\'
  @($Programs | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and $_.ExecutablePath -notmatch $Helpers })
}

# Rockstar's games come with a small program that starts Rockstar's launcher and goes again (PlayRDR2.exe, PlayGTAV.exe). It isn't the
# game yet. Taken for it, its going looked like "the game was closed", and the session ended while the player still had to sign in there
# (Red Dead Redemption 2, 2 January 2027)
function Select-Running($Programs, [string]$Folder) {
  $all = @(Select-Game $Programs $Folder)
  if ($all.Count -and (Test-Path -LiteralPath (Join-Path $Folder 'title.rgl'))) { $all = @($all | Where-Object { $_.Name -notmatch '^Play\w+\.exe$' }) }
  return $all
}
# A second store that a game hands over to, when it is open: the EA app, Ubisoft Connect, Rockstar's launcher
function Get-SecondStore([string]$First, $Programs) {
  if ($First -ne 'ea' -and @($Programs | Where-Object { $_.Name -eq 'EADesktop.exe' }).Count) { return 'ea' }
  if ($First -ne 'ubisoft' -and @($Programs | Where-Object { $_.Name -in 'upc.exe', 'UbisoftConnect.exe' }).Count) { return 'ubisoft' }
  if (@($Programs | Where-Object { $_.SessionId -ne 0 -and $_.ExecutablePath -match '\\Rockstar Games\\Launcher\\(Launcher|LauncherPatcher)\.exe$' }).Count) { return 'rockstar' }
}

# The launcher's own record has to be on this library, in the folder the order names
function Test-Installed($Library, $O) {
  $folder = Join-Path $Library.root $O.path
  if (-not (Get-Relative $Library $folder) -or -not (Test-Path -LiteralPath $folder -PathType Container)) { return $false }
  switch ($O.launcher) {
    'steam' {
      foreach ($apps in 'SteamLibrary\steamapps', 'Steam\steamapps', 'steamapps') {
        $file = Join-Path $Library.root "$apps\appmanifest_$($O.productId).acf"
        if ((Test-Path -LiteralPath $file) -and (Join-Path "$($Library.root)$apps\common" (Get-AcfValue (Read-Text $file) 'installdir')) -eq $folder) { return $true }
      }
      return $false
    }
    'epic' { return [bool]@(Get-EpicItems | Where-Object { -not $_.incomplete -and $_.itemId -ceq $O.productId -and $_.namespace -ceq $O.namespace -and $_.appName -ceq $O.appName -and $_.folder -eq $folder }).Count }
    'ubisoft' { return [bool]@(Get-UbisoftInstalls | Where-Object { $_.id -eq $O.productId -and $_.folder -eq $folder }).Count }
    'ea' { $ea = Read-EaInstaller $folder; return [bool]($ea -and $ea.ids -contains $O.productId) }
  }
  return $false
}

# Built here from the ids. An order whose link says anything else is refused.
function Get-Link($O) {
  $number = '^[1-9]\d{0,11}$'; $id = '^[A-Za-z0-9_-]{1,64}$'
  switch ($O.launcher) {
    'steam' { if ($O.productId -match $number) { return "steam://rungameid/$($O.productId)" } }
    'epic' { if ($O.productId -match $id -and $O.namespace -match $id -and $O.appName -match $id) { return "com.epicgames.launcher://apps/$($O.namespace)%3A$($O.productId)%3A$($O.appName)?action=launch&silent=true" } }
    'ubisoft' { if ($O.productId -match $number) { return "uplay://launch/$($O.productId)/0" } }
    'ea' { if ($O.productId -match $number) { return "origin2://game/launch?offerIds=$($O.productId)" } }
  }
  return $null
}

# What Windows itself would put behind the program for this link: the launcher's own template, filled in and otherwise
# unchanged. Epic writes %1 without quotes and ignores a link that comes with some. Get-Link lets no spaces or quotes
# through, so nothing can be added to the command. The unused places go first: links contain % signs themselves
function Get-LinkArguments($Handler, [string]$Link) {
  $rest = ($Handler.arguments -replace '"?%[2-9*]"?', '').Trim()
  if ($rest -notmatch '%1') { return "`"$Link`"" }
  return $rest.Replace('%1', $Link)
}

# Starts a program on the player's desktop, as the player and without administrator rights
function Start-AsPlayer($Player, [string]$Exe, [string]$Arguments) {
  $act = if ($Arguments) { New-ScheduledTaskAction -Execute "`"$Exe`"" -Argument $Arguments } else { New-ScheduledTaskAction -Execute "`"$Exe`"" }
  $who = New-ScheduledTaskPrincipal -UserId $Player.name -LogonType Interactive -RunLevel Limited
  # a launcher started by the task has to stay when the task is over
  $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances Parallel -ExecutionTimeLimit ([TimeSpan]::Zero)
  [void](Register-ScheduledTask -TaskName $OpenTask -Action $act -Principal $who -Settings $set -Force)
  Start-ScheduledTask -TaskName $OpenTask
}

# The launcher's program itself, the one that started last: Epic starts a first one that only makes way for the second
function Get-StoreMain([string]$Launcher, $Programs) { $Programs | Where-Object { $_.Name -eq $LauncherPrograms[$Launcher][0] -and $_.SessionId -ne 0 } | Sort-Object CreationDate -Descending | Select-Object -First 1 }
# Does it show its sign-in? Its own log says so. Should a new version word that differently: one that has been there for half a minute
# with the programs that draw its pages counts as well. A dead one has none of them
function Test-AtSignIn([string]$Launcher, $Player, $Programs) {
  $main = Get-StoreMain $Launcher $Programs; if (-not $main) { return $false }
  $pages = @($Programs | Where-Object { $_.Name -eq $LauncherPrograms[$Launcher][1] }).Count; if (-not $pages) { return $false }
  $text = if ($Launcher -eq 'epic') { Read-EpicLog $Player $main } else { Read-SteamSince $main.CreationDate 'console_log.txt' }
  return [string]$text -match 'SignInRouter\]\s+Navigation Complete|login window painted' -or ($pages -ge 3 -and ((Get-Date) - $main.CreationDate).TotalSeconds -ge 30)
}
# Opens launchers and stays until each of them shows its sign-in. One that dies on the way or gets stuck is opened again. Returns those
# that didn't get there
function Open-Stores([string[]]$Ids, $Player, [int]$Seconds = 25, [int]$Tries = 3) {
  $failed = @(); $open = @{}; foreach ($id in $Ids) { $open[$id] = @{ try = 0; gone = $null; clock = $null } }
  while ($open.Count) {
    foreach ($id in @($open.Keys)) {
      $x = $open[$id]; if ($x.clock) { continue }
      if ($x.try -ge $Tries) { Write-Note "$id did not get to its sign-in in $Tries tries"; $failed += $id; $open.Remove($id); continue }
      $x.try++; $x.gone = $null; Start-AsPlayer $Player (Get-LinkHandler $id).exe $(if ($id -eq 'epic') { $EpicSpeaks } else { $null }); $x.clock = [Diagnostics.Stopwatch]::StartNew(); Start-Sleep -Milliseconds 400
    }
    if (-not $open.Count) { break }
    Start-Sleep -Milliseconds 250; $programs = Get-Programs
    foreach ($id in @($open.Keys)) {
      $x = $open[$id]; if (Test-AtSignIn $id $Player $programs) { if ($x.try -gt 1) { Write-Note "$id is at its sign-in, at try $($x.try)" }; $open.Remove($id); continue }
      # Epic is gone for two seconds between its first start and its second. One that is still listed but has ended hangs, and won't come
      if (Get-StoreMain $id $programs) { $x.gone = $null } elseif (-not $x.gone) { $x.gone = Get-Date }
      $hangs = $x.gone -and ((Get-Date) - $x.gone).TotalSeconds -ge 1 -and @(Get-StoreIds $id | Where-Object { -not (Test-There $_) }).Count
      if ($hangs -or ($x.gone -and ((Get-Date) - $x.gone).TotalSeconds -ge 4) -or $x.clock.Elapsed.TotalSeconds -ge $Seconds) { [void](Stop-Programs (Get-StoreIds $id)); $x.clock = $null }
    }
  }
  return $failed
}
# The page a launcher has open belongs to the moment it was loaded: Epic's check for robots starts then, not when somebody types. So
# nobody gets one that is older than this (minutes)
$PageMinutes = 2
# Nothing of a page stays: its cookies and its cache go with the launcher. Only while nobody is signed in
function Close-Store([string]$Launcher, $Player) {
  $stuck = @(Stop-Programs (Get-StoreIds $Launcher)); $roots = Get-SignInRoots $Player
  foreach ($path in $(if ($Launcher -eq 'epic') { '{local}\EpicGamesLauncher\Saved\webcache*' } elseif ($Launcher -eq 'steam') { '{local}\Steam\htmlcache' })) { Get-Item -Path ($path -replace '^\{local\}', $roots.local.Replace('$', '$$')) -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }
  return -not $stuck.Count
}

function Invoke-Open($O) {
  $answer = [ordered]@{ id = [string]$O.id; attempt = [int]$O.attempt }
  $refuse = { param($why) $answer.error = $why; Write-State ([ordered]@{ id = $answer.id; attempt = $answer.attempt; error = $why }); return $answer }

  $state = Read-State
  if ($state -and $state.id -eq $O.id -and [int]$state.attempt -ge [int]$O.attempt) { return Get-Facts }

  $link = Get-Link $O
  if (-not $link -or $link -cne [string]$O.link -or [string]$O.id -notmatch '^[A-Za-z0-9_-]{1,64}$') { return & $refuse 'link_refused' }
  if ([string]$O.volume -ne $Serial) { return & $refuse 'not_installed' }
  try { $library = Get-Library -Quick } catch { return & $refuse 'not_installed' }
  if (-not (Test-Installed $library $O)) { return & $refuse 'not_installed' }
  $handler = Get-LinkHandler $O.launcher
  if (-not $handler) { return & $refuse 'launcher_missing' }
  $player = Get-Player
  if (-not $player) { return & $refuse 'no_desktop' }
  if (@(Get-SeatFaults $player (Get-Programs)).Count) { Repair-Seat $player; if (@(Get-SeatFaults $player (Get-Programs) | Where-Object { $_ -ne 'rules' }).Count) { return & $refuse 'not_locked' } }

  $arguments = Get-LinkArguments $handler $link
  if (-not $arguments.Contains($link) -or $link -match '[\s"]') { return & $refuse 'link_refused' }

  # someone else's account still here: open nothing. Caches a launcher makes without anyone signed in don't count
  $same = $state -and $state.id -eq $O.id -and (Get-Prop $state 'openedAt')
  if (-not $same) {
    # nobody has signed in for this session yet, so whatever is there is someone else's: away with it, and looked at once more
    try { $left = @(Get-LeftBehind $player); if ($left.Count) { Write-Note "found at the start, cleaned: $($left -join '; ')"; Clear-LeftBehind $player 'start'; $left = @(Get-LeftBehind $player) } } catch { $left = @('unknown') }
    if ($left.Count) { return & $refuse 'not_clean' }
  }
  $folder = Join-Path $library.root $O.path
  $programs = Get-Programs
  # sign in first, then the game: until someone is signed in, nothing from the library may start and the link isn't sent.
  # (A closed Epic launcher would throw it away anyway.) The other launchers don't say, and check it by themselves
  $wait = $O.launcher -in 'steam', 'epic' -and (Test-SignedIn $O.launcher $player $programs) -ne $true
  if (-not (Set-GameRules $(if ($wait) { '' } else { $folder }))) { return & $refuse 'not_locked' }
  # the other launchers that were waiting at their sign-in go; the picked one is used as it is
  if (-not $same) {
    foreach ($id in $LauncherPrograms.Keys) { if ($id -ne $O.launcher) { $programs | Where-Object { $LauncherPrograms[$id] -contains $_.Name -and $_.SessionId -ne 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } } }
  }
  $running = @(Select-Game $programs $folder)
  # what was there before us is the player's own and stays
  $mine = [ordered]@{
    id = [string]$O.id; attempt = [int]$O.attempt; launcher = [string]$O.launcher; folder = $folder; openedAt = [DateTime]::UtcNow.ToString('o')
    before = @(if ($same) { $state.before } else { $running | ForEach-Object { [int]$_.ProcessId } })
    launcherWasUp = $(if ($same) { [bool]$state.launcherWasUp } else { $false })  # one that waited here is ours
    startedAt = $null; lastSeenAt = $null; program = $null
    # its link still has to be sent. The ids are kept, not the link: it is built and checked again then
    empty = -not $same  # looked: nobody's sign-in was here
    waits = [bool]($wait -and -not $running.Count); volume = [string]$O.volume; path = [string]$O.path
    productId = [string]$O.productId; namespace = [string]$O.namespace; appName = [string]$O.appName
    refusals = $(if ($same -and (Get-Prop $state 'refusals')) { $state.refusals } else { New-Refusals }); clock = $(if ($same -and (Get-Prop $state 'clock')) { $state.clock } else { New-Clock $programs })
  }
  $title = Split-Path $folder -Leaf
  $fresh = $mine.waits -and (Test-FreshPage ([string]$O.launcher) $player $programs)
  # an old page goes before the black screen hears of this session: it ends the session when the store's window goes
  if ($mine.waits -and -not $fresh) { [void](Close-Store ([string]$O.launcher) $player) }
  Set-Screen $(if ($wait) { $SignInText } else { "Starting $title" }) $handler.exe $folder
  Write-State $mine
  if ($mine.waits) {
    if (-not $fresh) { [void](Open-Stores @([string]$O.launcher) $player) }
  } elseif (-not $running.Count) {
    Start-AsPlayer $player $handler.exe $arguments
  }
  return Get-Facts  # a launcher that waited at its sign-in is seen at once
}
$SignInText = 'Sign in to your own account. Your time starts with the game.'
# Is the store at its sign-in, with a page that isn't old? Steam draws its sign-in itself and renews it
function Test-FreshPage([string]$Launcher, $Player, $Programs) {
  if (-not (Test-AtSignIn $Launcher $Player $Programs)) { return $false }
  return $Launcher -ne 'epic' -or ((Get-Date) - (Get-StoreMain $Launcher $Programs).CreationDate).TotalMinutes -lt $PageMinutes
}
# "Load the sign-in again": the player asked for it, or Epic told them to. The same session, the same clock. Never with somebody signed
# in, and never with a game running
function Invoke-Reload($O) {
  $s = Read-State
  if (-not $s -or $s.id -ne [string]$O.id -or [int]$s.attempt -ne [int]$O.attempt -or (Get-Prop $s 'error') -or (Get-Prop $s 'cleaned')) { return Get-Facts }
  if ([int](Get-Prop $s 'reloads') -ge [int]$O.n) { return Get-Facts }  # was done already
  $mark = { param($name, $value) Add-Member -InputObject $s -NotePropertyName $name -NotePropertyValue $value -Force }
  $player = Get-Player; $programs = Get-Programs; $handler = Get-LinkHandler ([string]$s.launcher)
  if ((Get-Prop $s 'waits') -and -not (Get-Prop $s 'wasIn') -and $player -and $handler -and (Test-SignedIn $s.launcher $player $programs 0) -ne $true -and -not @(Select-Game $programs $s.folder).Count) {
    [void](Close-Store $s.launcher $player)
    # as if it had never been open: otherwise its going would count as "the player closed the store"
    & $mark 'wasUp' $false; & $mark 'goneAt' $null; & $mark 'outAt' $null; & $mark 'reloads' ([int]$O.n); Write-State $s
    Set-Screen $SignInText $handler.exe $s.folder  # the black screen forgets the old window as well
    $left = @(Open-Stores @([string]$s.launcher) $player)
    Write-Note "the sign-in of $($s.launcher) was loaded again ($($O.n))$(if ($left.Count) { ', but it did not come' })"
  } else { & $mark 'reloads' ([int]$O.n); Write-State $s }
  return Get-Facts
}

# ── What can be seen of it ───────────────────────────────────────────────────────────────────────────────────────────

# What the Epic launcher that runs now has written about itself. Older logs belong to someone else's session
function Read-EpicLog($Player, $Epic) {
  $log = Join-Path (Get-Reg "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($Player.sid)" 'ProfileImagePath') 'AppData\Local\EpicGamesLauncher\Saved\Logs\EpicGamesLauncher.log'
  if (-not $Epic -or -not (Test-Path -LiteralPath $log) -or (Get-Item -LiteralPath $log).LastWriteTime -lt $Epic.CreationDate) { return $null }
  $file = New-Object IO.StreamReader ([IO.File]::Open($log, 'Open', 'Read', 'ReadWrite, Delete'))
  try { return $file.ReadToEnd() } finally { $file.Dispose() }
}

# Epic checks the account when it gets a link to a game, and writes down what it found for exactly that game. Its last word counts:
# a "not owned" from its memory is asked again at Epic first ("Refreshing"), and until then it says nothing.
function Get-EpicVerdict([string]$Text, [string]$Namespace, [string]$Item, [string]$App) {
  $id = [regex]::Escape("${Namespace}:${Item}:${App}")
  $last = [regex]::Matches($Text, "AppLaunchUriHandler: [^\r\n]*AppId:? $id[^\r\n]*") | ForEach-Object { $_.Value } | Where-Object { $_ -match 'ownership status is|is not owned|Refreshing entitlement' } | Select-Object -Last 1
  if ($last -match 'ownership status is Owned\b') { return $true }
  if ($last -match 'Application is not owned') { return $false }
  return $null
}

# Ubisoft Connect keeps the list of what the signed-in account owns: a signature, then one record per product that starts with
# its number. Only numbers are looked at. Nothing is returned unless the whole list can be read to its end.
function Read-UbisoftOwned([byte[]]$Bytes) {
  $at = 0x108
  if ($Bytes.Length -le $at) { return $null }
  $number = { param([ref]$i, $end) [uint64]$v = 0; $shift = 0
    while ($i.Value -lt $end -and $shift -lt 64) { $b = $Bytes[$i.Value]; $i.Value++; $v = $v -bor ([uint64]($b -band 0x7F) -shl $shift); if ($b -lt 0x80) { return $v }; $shift += 7 }
    throw 'cut off' }
  $ids = New-Object 'Collections.Generic.HashSet[string]'
  try {
    while ($at -lt $Bytes.Length) {
      $tag = & $number ([ref]$at) $Bytes.Length
      if ($tag -eq 0x0A) {
        $size = & $number ([ref]$at) $Bytes.Length; $end = $at + [int]$size
        if ($size -lt 2 -or $end -gt $Bytes.Length) { return $null }
        $in = $at; $n = 0
        while ($in -lt $end -and $n -lt 2) {
          $t = & $number ([ref]$in) $end
          if ($t -ne 0x08 -and $t -ne 0x10) { break }
          [void]$ids.Add([string](& $number ([ref]$in) $end)); $n++
        }
        if (-not $n) { return $null }
        $at = $end
      } elseif (($tag -band 7) -eq 0) { [void](& $number ([ref]$at) $Bytes.Length) }
      elseif (($tag -band 7) -eq 2) { $size = & $number ([ref]$at) $Bytes.Length; $at += [int]$size }
      else { return $null }
    }
  } catch { return $null }
  if (-not $ids.Count) { return $null }
  return , @($ids)
}
# ── One sign-in, every game of that store ──
# After the sign-in the store's own app is asked about all of its games on this library at once, before the picked one is opened.
# So the website knows them all the next time, before a machine is started. Only our own games are looked at; the rest of what
# an account owns is neither kept nor counted.

# ── What Steam sets up before a game's start ─────────────────────────────────────────────────────────────────────────

# Before it starts a game Steam goes through the game's "install scripts": entries in the registry and language files, which it does
# itself, and installers for parts from Microsoft or an anti-cheat, which need administrator rights. The player has none, Windows
# refuses, and Steam waits for ever: the store has said yes and no game comes (seen with Need for Speed Heat, 25 December 2026).
# So the machine runs those beforehand, with Steam's own program, which checks Valve's signature on the script
$SteamService = "${env:ProgramFiles(x86)}\Steam\bin\steamservice.exe"
function Get-AcfPairs([string]$Text, [string]$Block) {
  $m = [regex]::Match($Text, "(?s)`"$Block`"\s*\{([^{}]*)\}"); $pairs = [ordered]@{}
  if ($m.Success) { foreach ($x in [regex]::Matches($m.Groups[1].Value, '"([^"]+)"\s+"([^"]*)"')) { $pairs[$x.Groups[1].Value] = $x.Groups[2].Value -replace '\\\\', '\' } }
  return $pairs
}
function Get-InstallScripts($Library, [string]$App) {
  if ($App -notmatch '^[1-9]\d{0,11}$') { return }
  $file = "$($Library.root)SteamLibrary\steamapps\appmanifest_$App.acf"
  if (-not (Test-Path -LiteralPath $file)) { return }
  $text = Read-Text $file; $game = "$($Library.root)SteamLibrary\steamapps\common\$(Get-AcfValue $text 'installdir')"
  $common = "${env:ProgramFiles(x86)}\Steam\steamapps"; $shared = @{}
  if (Test-Path -LiteralPath "$common\appmanifest_228980.acf") { $shared = Get-AcfPairs (Read-Text "$common\appmanifest_228980.acf") 'InstallScripts' }
  foreach ($depot in (Get-AcfPairs $text 'SharedDepots').Keys) { if ($shared.Contains($depot)) { [pscustomobject]@{ app = '228980'; path = "$common\common\Steamworks Shared\$($shared[$depot])"; game = "$common\common\Steamworks Shared" } } }
  foreach ($x in (Get-AcfPairs $text 'InstallScripts').Values) { [pscustomobject]@{ app = $App; path = "$game\$x"; game = $game } }
}
# Valve's text format: a list of pairs, where a value is a text or again such a list
function Read-Pairs([string]$Text) {
  $top = New-Object Collections.ArrayList; $stack = New-Object Collections.Stack; $at = $top; $key = $null
  foreach ($m in [regex]::Matches($Text, '//[^\r\n]*|"((?:[^"\\]|\\.)*)"|[{}]')) {
    $c = $m.Value[0]
    if ($c -eq '/') { continue }
    if ($c -eq '{') { $list = New-Object Collections.ArrayList; [void]$at.Add(@{ name = [string]$key; value = $list }); $stack.Push($at); $at = $list; $key = $null }
    elseif ($c -eq '}') { if ($stack.Count) { $at = $stack.Pop() }; $key = $null }
    elseif ($null -eq $key) { $key = $m.Groups[1].Value -replace '\\(.)', '$1' }
    else { [void]$at.Add(@{ name = $key; value = ($m.Groups[1].Value -replace '\\(.)', '$1') }); $key = $null }
  }
  return , $top
}
function Get-Pair($List, [string]$Name) { foreach ($p in $List) { if ($p.name -eq $Name) { return , $p.value } } return $null }
# Where Steam notes that a step is done. It is a 32-bit program, so for the machine that is WOW6432Node; for the person it is the player
function Get-MarkPlaces([string]$Key, [string]$Sid) {
  $Key = $Key.TrimEnd('\')
  if ($Key -match '^HKEY_CURRENT_USER\\(.+)$') { "Registry::HKEY_USERS\$Sid\$($Matches[1])" }
  elseif ($Key -match '^HKEY_LOCAL_MACHINE(?:_WOW64_\d\d)?\\SOFTWARE\\(.+)$') { "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\WOW6432Node\$($Matches[1])"; "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\$($Matches[1])" }
}
function Test-Mark([string]$Key, [string]$Name, [string]$Sid, [int64]$Least = 1, $Word = $null) {
  foreach ($k in @(Get-MarkPlaces $Key $Sid)) {
    if (-not (Test-Path -LiteralPath $k)) { continue }
    $v = (Get-Item -LiteralPath $k).GetValue($Name)
    if ($null -eq $v) { continue }
    if ($null -ne $Word) { if ([string]$v -eq [string]$Word) { return $true } } elseif (($v -as [int64]) -ge $Least) { return $true }
  }
  return $false
}
# The installers Steam would still run at this game's start, by its own marks. Empty = it goes straight on to the game
function Get-OpenSteps($Library, [string]$App, $Player) {
  foreach ($x in @(Get-InstallScripts $Library $App)) {
    if (-not (Test-Path -LiteralPath $x.path)) { continue }
    $script = Get-Pair (Read-Pairs (Read-Text $x.path)) 'InstallScript'
    $run = Get-Pair $script 'Run Process'
    foreach ($step in $run) {
      $b = $step.value; $os = Get-Pair $b 'Requirement_OS'
      if ((Get-Pair $os 'Is64BitWindows') -eq '0') { continue }
      $type = Get-Pair $os 'OSType'; if ($type -and $type -notmatch '^Windows 1[01]') { continue }
      $exe = Get-Pair $b 'Process 1'; if (-not $exe) { $exe = Get-Pair $b 'Process' }; if (-not $exe) { continue }
      $key = Get-Pair $b 'HasRunKey'; if (-not $key) { $key = "HKEY_LOCAL_MACHINE\SOFTWARE\Valve\Steam\Apps\$($x.app)" }
      $name = Get-Pair $b 'RunKeyName'; if (-not $name) { $name = $step.name }
      $least = Get-Pair $b 'MinimumHasRunValue'; if (-not $least) { $least = 1 }
      if (Test-Mark $key $name $Player.sid $least) { continue }
      $text = Get-Pair $b 'HasRunStringKey'
      if ($text -and $text -match '^(.+)\\([^\\]+)$' -and (Test-Mark $Matches[1] $Matches[2] $Player.sid 1 (Get-Pair $b 'HasRunStringValue'))) { continue }
      [pscustomobject]@{ app = $x.app; script = $x.path; game = $x.game; step = [string]$name; program = $exe; key = $key; least = $least }
    }
  }
}
# Is what a step would install here already, the same or newer? Its old installer would go over a newer launcher, or refuse for ever
function Test-Here([string]$Program, [string]$Step, [string]$Game) {
  if ($Program -match 'EAappInstaller\.exe$') { return [bool](Get-LinkHandler 'ea') }
  if ($Program -match 'UbisoftConnectInstaller\.exe$') { return [bool](Get-LinkHandler 'ubisoft') }
  if ($Program -match 'Rockstar-Games-Launcher\.exe$') { return [bool](Get-LinkHandler 'rockstar') }
  if ($Program -match 'Social-Club-Setup\.exe$') { return Test-Path -LiteralPath "$env:ProgramFiles\Rockstar Games\Social Club\SocialClubHelper.exe" }
  # EA's older tool for the same anti-cheat shows a window; the installer next to it does the work
  if ($Program -match 'EAAntiCheat\.Installer\.Tool\.exe$') { return Test-Path -LiteralPath (Join-Path $Game 'EAAntiCheat.Installer.exe') }
  # this Windows has a newer .NET 4 inside, and the old installers refuse to run on it
  if ($Program -match 'dotnet|\.NET Framework 4') { return [int](Get-Reg 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' 'Release') -ge 528040 }
  # Microsoft's Visual C++ 2015 to 2022 is one and the same part, and a newer one counts
  if ($Program -match 'Visual C\+\+ 20(15|17|19|22) (x64|x86)\.cmd$|vc_?redist\.(x64|x86)\.exe$') {
    $kind = if ($Program -match 'x64') { 'x64' } else { 'x86' }; $have = [version]'0.0'
    foreach ($root in 'HKLM:\SOFTWARE\WOW6432Node\Microsoft', 'HKLM:\SOFTWARE\Microsoft') { $v = [string](Get-Reg "$root\VisualStudio\14.0\VC\Runtimes\$kind" 'Version'); if ($v -match '^v?(\d+\.\d+\.\d+)') { $have = [version]$Matches[1] } }
    $asks = [regex]::Match($Step, '(\d+\.\d+\.\d+)').Groups[1].Value
    return [bool]($asks -and [version]$asks -ge [version]'14.0.0' -and $have -ge [version]$asks)
  }
  return $false
}
# With full rights only what its maker has signed. A .bat may do nothing but call such programs next to it
function Test-Signed([string]$File) {
  if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return $false }
  if ($File -notmatch '\.(bat|cmd)$') { return (Get-AuthenticodeSignature -LiteralPath $File).Status -eq 'Valid' }
  foreach ($line in (Read-Text $File) -split "`r?`n") {
    if ($line -match '^\s*(@?echo off|rem\b.*|::.*|cd /d "%~dp0"|exit( /b)?( %errorlevel%| \d+)?)?\s*$') { continue }
    if ($line -match '[&|<>^]' -or $line -notmatch '^\s*"?(?:%~dp0)?([\w.+-]+\.exe)"?(\s.*)?$') { return $false }
    if (-not (Test-Signed (Join-Path (Split-Path $File) $Matches[1]))) { return $false }
  }
  return $true
}
function Set-Mark([string]$Key, [string]$Name, [int]$Value, [string]$Sid) {
  $to = @(Get-MarkPlaces $Key $Sid)[0]
  if (-not $to) { return }
  if (-not (Test-Path -LiteralPath $to)) { [void](New-Item -Path $to -Force) }
  [void](New-ItemProperty -LiteralPath $to -Name $Name -Value $Value -PropertyType DWord -Force)
}
# Clears what is open, and returns the steps that stay open. Nothing open: a few hundredths of a second
function Invoke-SteamSetup($Library, [string]$App, $Player, [int]$Seconds = 120) {
  $open = @(Get-OpenSteps $Library $App $Player)
  if (-not $open.Count) { return }
  $lock = New-Object Threading.Mutex($false, 'Global\NimbuzSetup'); $mine = $false
  try { $mine = $lock.WaitOne($Seconds * 1000) } catch [Threading.AbandonedMutexException] { $mine = $true }
  if (-not $mine) { return $open }
  try {
    foreach ($o in $open) { if (Test-Here $o.program $o.step $o.game) { Set-Mark $o.key $o.step ([int]$o.least) $Player.sid } }
    foreach ($f in @(Get-OpenSteps $Library $App $Player | Group-Object script)) {
      if (@($f.Group | Where-Object { -not (Test-Signed ($_.program -replace '%INSTALLDIR%', $_.game)) }).Count) { continue }
      $p = Start-Process -FilePath $SteamService -ArgumentList "/installscript `"$($f.Name)`" $($f.Group[0].app)" -PassThru -WindowStyle Hidden
      if (-not $p.WaitForExit($Seconds * 1000)) {
        Get-Programs | Where-Object { $_.ParentProcessId -eq $p.Id } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
      }
      # some keep their "done" with the person who ran it, and that was the machine
      foreach ($o in $f.Group) { if ($o.key -like 'HKEY_CURRENT_USER\*' -and (Test-Mark $o.key $o.step 'S-1-5-18' $o.least)) { Set-Mark $o.key $o.step ([int]$o.least) $Player.sid } }
    }
  } finally { $lock.ReleaseMutex(); $lock.Dispose() }
  Get-OpenSteps $Library $App $Player
}
# All games, when nobody is on. What stayed open is tried again only after Steam has changed that game
$SetupFile = Join-Path $StateDir 'setup.json'
function Invoke-SetupAll($Library, $Player, [int]$Seconds = 60) {
  $until = (Get-Date).AddSeconds($Seconds); $known = @{}; $left = @(); $folder = "$($Library.root)SteamLibrary\steamapps"
  if (Test-Path -LiteralPath $SetupFile) { try { (Read-Text $SetupFile | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $known[$_.Name] = [string]$_.Value } } catch { } }
  foreach ($a in @(Get-ChildItem -Path $folder -Filter 'appmanifest_*.acf' -File -ErrorAction SilentlyContinue)) {
    $id = [regex]::Match($a.Name, '\d+').Value; $text = Read-Text $a.FullName; $game = Join-Path "$folder\common" (Get-AcfValue $text 'installdir')
    # EA's anti-cheat doesn't let these run here, so there is nothing to prepare
    if ($id -eq '228980' -or @(Get-ChildItem -LiteralPath $game -Filter 'EAAntiCheat*' -ErrorAction SilentlyContinue).Count) { continue }
    $build = "$(Get-AcfValue $text 'buildid')"
    if ($known[$id] -eq $build -or (Get-Date) -gt $until) { continue }
    $open = @(Invoke-SteamSetup $Library $id $Player)
    if ($open.Count) { $known[$id] = $build; $left += "$(Split-Path $game -Leaf): $(($open | ForEach-Object { $_.step }) -join ', ')" }
  }
  if ($left.Count) { Write-Note "Steam's setup, still open: $($left -join '; ')"; [IO.File]::WriteAllText($SetupFile, (Write-Json $known)) }
  return $left
}

# Steam: with Valve's own developer kit when it is there (ISteamApps::BIsSubscribedApp, see SteamOwned.cs), else Steam's
# built-in command "licenses_for_app", which writes its answer to Steam's log
$SteamOwned = Join-Path $SeatDir 'SteamOwned.exe'
$SteamSilent = Join-Path $StateDir 'steam-says-nothing.txt'

function Get-SteamIds($Library) {
  @(Get-ChildItem -Path "$($Library.root)SteamLibrary\steamapps" -Filter 'appmanifest_*.acf' -File -ErrorAction SilentlyContinue | ForEach-Object { [regex]::Match($_.Name, '\d+').Value } | Where-Object { $_ -and $_ -ne '228980' })
}
function Start-SteamQuestion($State, $Player, $Handler) {
  $mine = [string]$State.productId
  $ids = @($mine) + @(Get-SteamIds (Get-Library -Quick) | Where-Object { $_ -ne $mine })
  if (Test-Path -LiteralPath $SteamOwned) { Start-AsPlayer $Player $SteamOwned "$($State.id) $($ids -join ',')"; return 'kit' }
  if (Test-Path -LiteralPath $SteamSilent) { return 'none' }
  Start-AsPlayer $Player $Handler.exe (($ids | ForEach-Object { "+licenses_for_app $_" }) -join ' ')
  return 'command'
}
# What Steam answered: yes and no are its own words for exactly these games
function Get-SteamAnswer($State, $Player, [string]$Log) {
  $ids = @(Get-SteamIds (Get-Library -Quick)); $yes = @(); $no = @()
  if ($State.asked -eq 'kit') {
    $home_ = Get-Reg "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($Player.sid)" 'ProfileImagePath'
    $file = "$home_\AppData\Local\Nimbuz\owned-$($State.id).txt"
    if (Test-Path -LiteralPath $file) {
      $lines = @((Read-Text $file) -split "`r?`n")
      if ($lines -contains 'end') { $yes = @($lines | Where-Object { $_ -match '^\d+=1$' } | ForEach-Object { $_.Split('=')[0] }); $no = @($lines | Where-Object { $_ -match '^\d+=0$' } | ForEach-Object { $_.Split('=')[0] }); Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
    }
  } else {
    $text = [regex]::Replace($Log, '(?m)^\[[^\]]+\] ?', '')
    $no = @([regex]::Matches($text, 'No active license found for appID (\d+)') | ForEach-Object { $_.Groups[1].Value })
    $apps = @([regex]::Matches($text, '(?s)License packageID \d+:.*?- Apps\s*:([\d,\s]+)') | ForEach-Object { [regex]::Matches($_.Groups[1].Value, '\d+') } | ForEach-Object { $_.Value })
    $yes = @($apps)
  }
  $yes = @($ids | Where-Object { $yes -contains $_ }); $no = @($ids | Where-Object { $no -contains $_ -and $yes -notcontains $_ })
  return @{ yes = $yes; no = $no; all = [bool]($yes.Count + $no.Count -ge $ids.Count) }
}

# Epic: its app loads the list of owned games at the sign-in and writes it down when it is told to (-LogCmds)
$EpicSpeaks = '-LogCmds="LogCommunityPortalOSS VeryVerbose"'
function Read-EpicOwned([string]$Text, $Items) {
  $n = [regex]::Matches($Text, '\.\.\.found (\d+) entitled apps') | Select-Object -Last 1
  if (-not $n) { return $null }
  $list = @([regex]::Matches($Text, 'LogCommunityPortalOSS: (?:VeryVerbose|Verbose): ([^\r\n]*)') | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_ -notmatch 'OnQuery|Request|duplicate|Initialise' })
  $all = $list -join "`n"
  return @{ count = [int]$n.Groups[1].Value; lines = $list.Count; yes = @($Items | Where-Object { $all.Contains([string]$_.appName) -or $all.Contains([string]$_.itemId) } | ForEach-Object { [string]$_.itemId }) }
}
$EpicListProven = $false

# True once a real account's list was seen to agree with its library. Until then a missing game isn't called "not owned"
$UbisoftListProven = $false

# What the store's own launcher says about the account that is signed in: is this game its own, and which of the others here are.
# Never who it is, and nothing about games that aren't installed here.
function Get-Verdict($State, $Player, $Programs) {
  $v = @{ owned = $null; library = $null; owns = $null }
  if (-not $Player) { return $v }
  if ($State.launcher -eq 'epic') {
    $epic = $Programs | Where-Object { $_.Name -eq 'EpicGamesLauncher.exe' } | Sort-Object CreationDate | Select-Object -First 1
    $text = Read-EpicLog $Player $epic
    if ($text) {
      $v.owned = Get-EpicVerdict $text $State.namespace $State.productId $State.appName
      $list = Read-EpicOwned $text @(Get-EpicItems)
      if ($list) {
        if (-not (Get-Prop $State 'listSeen')) {
          Write-Note "Epic's list: $($list.count) owned apps, $($list.lines) lines, $($list.yes.Count) of our games"
          Add-Member -InputObject $State -NotePropertyName listSeen -NotePropertyValue $true -Force; Write-State $State
        }
        if ($list.yes.Count) { $v.owns = $list.yes }
        if ($EpicListProven -and $list.lines -ge $list.count) { $v.library = $list.yes; if ($null -eq $v.owned) { $v.owned = $list.yes -contains [string]$State.productId } }
      }
    }
  } elseif ($State.launcher -eq 'ubisoft') {
    $since = [DateTime]::Parse([string]$State.openedAt, $null, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    $home_ = Get-Reg "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($Player.sid)" 'ProfileImagePath'
    $file = @(Get-ChildItem -Path "$home_\AppData\Local\Ubisoft Game Launcher\cache\ownership\*", "${env:ProgramFiles(x86)}\Ubisoft\Ubisoft Game Launcher\cache\ownership\*" -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTimeUtc -ge $since } | Sort-Object LastWriteTimeUtc -Descending) | Select-Object -First 1
    if ($file) {
      $owned = Read-UbisoftOwned ([IO.File]::ReadAllBytes($file.FullName))
      $here = @(Get-UbisoftInstalls | ForEach-Object { [string]$_.id })
      $match = @($here | Where-Object { $owned -contains $_ })
      if (-not (Get-Prop $State 'listSeen')) {
        Write-Note "Ubisoft's list: $($file.Length) bytes, $(if ($null -eq $owned) { 'not readable' } else { "$(@($owned).Count) numbers, $($match.Count) of the $($here.Count) games here" })"
        Add-Member -InputObject $State -NotePropertyName listSeen -NotePropertyValue $true -Force; Write-State $State
      }
      if ($match -contains [string]$State.productId) { $v.owned = $true }
      if ($match.Count) { $v.owns = $match }
      if ($UbisoftListProven -and $null -ne $owned) { $v.library = $match; if ($null -eq $v.owned) { $v.owned = $false } }
    }
  }
  return $v
}

# Does Epic wait for the player to accept a publisher's agreement? It asks for each one when it starts the game, and shows it when
# the account hasn't accepted it yet. Seen with SEGA's on 30 December 2026: the start then stands still until they press Accept
function Get-EpicAsks([string]$Text, [string]$Namespace, [string]$Item, [string]$App) {
  $id = [regex]::Escape($Namespace) + '(?:%3A|:)' + [regex]::Escape($Item) + '(?:%3A|:)' + [regex]::Escape($App)
  $start = [regex]::Matches($Text, "Started processing URI [^\r\n]*$id") | Select-Object -Last 1
  if (-not $start) { return $null }
  $after = $Text.Substring($start.Index)
  $ask = [regex]::Matches($after, 'EulaService::GetAgreement request for key (\S+)') | Select-Object -Last 1
  if (-not $ask) { return $null }
  $after = $after.Substring($ask.Index); $shown = [regex]::Match($after, 'EulaViewModel - Rec\w+ Eula changed event')
  if (-not $shown.Success -or $after -match "already accepted the agreement $([regex]::Escape($ask.Groups[1].Value))") { return $null }
  if ($after.Substring($shown.Index) -match 'AcceptAgreement|Sync Started for|Started tracking playtime') { return $null }
  return 'agreement'
}

# What Steam waits for, from its own log since this session's launcher started. Its last word about the game counts
function Get-SteamAsks([string]$Text, [string]$App) {
  $last = [regex]::Matches($Text, "GameAction \[AppID $([regex]::Escape($App)), ActionID \d+\] : LaunchApp [^\r\n]*") | ForEach-Object { $_.Value } | Select-Object -Last 1
  if ($last -match 'waiting for user response to (\w+)') { return $(if ($Matches[1] -match 'Eula') { 'agreement' } else { 'question' }) }
  if ($last -match 'changed task to (RunningInstallScript|ProcessingInstallScript)') { return 'installers' }
  if ($last -match 'changed task to (ProcessingShaderCache|DownloadingWorkshop\w*|SynchronizingCloud)') { return 'setup' }
  return $null
}
# Did Steam let this account have the game? It gives out the game's ticket only to someone who owns it, and everything after that
# step comes later. "No subscription" (5) is its word for "not owned"; sending the player to the shop page means the same.
function Get-SteamVerdict([string]$Text, [string]$App) {
  $id = [regex]::Escape($App)
  $steps = @([regex]::Matches($Text, "GameAction \[AppID $id, ActionID \d+\] : LaunchApp ([^\r\n]*)") | ForEach-Object { $_.Groups[1].Value })
  if (@($steps | Where-Object { $_ -match '(changed task to|response to) (ShowEula|ShowLaunchOption|ShowCDKey|CheckShaderDepotManifest|RunningInstallScript|Synchronizing\w+|SiteLicenseSeatCheckout|ShowInterstitials|DelayLaunch|CreatingProcess|WaitingGameWindow|Completed)' }).Count) { return $true }
  if (@($steps | Where-Object { $_ -match 'failed with AppError_5\b' }).Count -or $Text -match "steam://store/$id\b") { return $false }
  return $null
}
function Read-SteamLog($State, [string]$Name = 'console_log.txt') { Read-SteamSince ([DateTime]::Parse([string]$State.openedAt, $null, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime()) $Name }
function Read-SteamSince([DateTime]$From, [string]$Name) {
  $log = "${env:ProgramFiles(x86)}\Steam\logs\$Name"
  if (-not (Test-Path -LiteralPath $log)) { return '' }
  $since = $From.ToString('yyyy-MM-dd HH:mm:ss')
  $file = New-Object IO.StreamReader ([IO.File]::Open($log, 'Open', 'Read', 'ReadWrite, Delete'))
  try { if ($file.BaseStream.Length -gt 200000) { [void]$file.BaseStream.Seek(-200000, 'End') }; $text = $file.ReadToEnd() } finally { $file.Dispose() }
  # every line starts with its time; only those of this session
  return (@($text -split "`n" | Where-Object { $_.Length -gt 21 -and $_[0] -eq '[' -and [string]::CompareOrdinal($_.Substring(1, 19), $since) -ge 0 }) -join "`n")
}

# The licence agreement of this game in this session, from the log of Steam's window: when it was shown and when it was accepted.
# Steam asks for it in every session, because nothing of the last player is kept here
function Get-Agreement($State) {
  $text = Read-SteamLog $State 'webhelper_js.txt'; $id = [regex]::Escape([string]$State.productId); $at = @{ shown = $null; given = $null }
  foreach ($x in @(@('shown', 'prompt for eula'), @('given', 'eulas complete'))) {
    $m = [regex]::Matches($text, "(?m)^\[([\d-]+ [\d:]+)\] SteamUI: INFO: $($x[1]) ${id}_") | Select-Object -Last 1
    if ($m) { $at[$x[0]] = [DateTime]::ParseExact($m.Groups[1].Value, 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture) }
  }
  return $at
}
# Does Steam do nothing any more about a start it was given? After an accepted agreement it leaves it at that: seen in every start
# on 25 December 2026, where the player had to find the game in Steam's library and press Play. $Quiet: how long nothing may happen
$QuietAfterYes = 3; $Quiet = 12; $MostStarts = 3
function Test-Stalled($State, [string]$Log, $Agreement, [DateTime]$Now) {
  if ([int](Get-Prop $State 'sentAgain') -ge $MostStarts) { return $false }
  $open = $Agreement.shown -and (-not $Agreement.given -or $Agreement.given -lt $Agreement.shown)
  if ($open) { return $false }  # theirs to answer, or they said no
  $times = @(if ($Agreement.given) { $Agreement.given })
  $last = [regex]::Matches($Log, "(?m)^\[([\d-]+ [\d:]+)\] GameAction \[AppID $([regex]::Escape([string]$State.productId)), ActionID \d+\] : LaunchApp ([^\r\n]*)") | Select-Object -Last 1
  # Steam has done its part: the game comes now, or the second store it went on to
  if ($last -and $last.Groups[2].Value -match 'task to (CreatingProcess|WaitingGameWindow|Completed)') { return $false }
  if ($last) { $times += [DateTime]::ParseExact($last.Groups[1].Value, 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture) }
  if (Get-Prop $State 'sentAt') { $times += [DateTime]::Parse([string]$State.sentAt, $null, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime() }
  if (-not $times.Count) { return $false }
  $newest = $times | Sort-Object | Select-Object -Last 1
  return ($Now.ToLocalTime() - $newest).TotalSeconds -ge $(if ($Agreement.given -and $newest -le $Agreement.given.AddSeconds(1)) { $QuietAfterYes } else { $Quiet })
}

# Yes, no, or nothing when the launcher doesn't say. Whether someone is signed in, never who.
function Test-SignedIn([string]$Launcher, $Player, $Programs, [int]$Patience = 20, [bool]$WasIn = $false) {
  if (-not $Player) { return $null }
  if ($Launcher -eq 'epic') {
    $epic = $Programs | Where-Object { $_.Name -eq 'EpicGamesLauncher.exe' } | Sort-Object CreationDate | Select-Object -First 1
    $text = Read-EpicLog $Player $epic
    if (-not $text) { return $null }
    # every line of its online part starts with the state it is in; only that word is looked at
    $word = [regex]::Matches($text, '\[EOS SDK: (LoggedIn|NotLoggedIn|LoggingIn|LoggedOut)\]') | Select-Object -Last 1
    if (-not $word) { return $null }
    if ($word.Groups[1].Value -eq 'LoggedIn') { return $true }
    if ($WasIn -and $word.Groups[1].Value -eq 'LoggingIn') { return $null }  # it only renews itself
    # it signs in by itself in the first seconds when the account is remembered
    if (((Get-Date) - $epic.CreationDate).TotalSeconds -lt $Patience) { return $null }
    return $false
  }
  if ($Launcher -eq 'steam') {
    $user = Get-Reg "Registry::HKEY_USERS\$($Player.sid)\Software\Valve\Steam\ActiveProcess" 'ActiveUser'
    if ($null -ne $user) { return $user -ne '0' }
  }
  return $null
}

# Who started it: true = its launcher (or a launcher that one hands over to), false = the desktop, nothing = can't be told any more
function Test-ByLauncher($Programs, $Program) {
  $names = @($LauncherPrograms.Values | ForEach-Object { $_ }) + 'Launcher.exe', 'RockstarService.exe', 'steamservice.exe'
  $at = $Program
  for ($i = 0; $i -lt 12 -and $at; $i++) {
    $up = $Programs | Where-Object { $_.ProcessId -eq $at.ParentProcessId -and $_.CreationDate -le $at.CreationDate } | Select-Object -First 1
    if (-not $up) { return $null }
    if ($names -contains $up.Name -and $up.ExecutablePath -match '^[A-Z]:\\Program Files( \(x86\))?\\') { return $true }
    if ($up.Name -match '^(explorer|cmd|powershell|pwsh|wscript|cscript|mshta|msedge|RuntimeBroker)\.exe$') { return $false }
    $at = $up
  }
  return $null
}

# One session, one game: anything else from the library is stopped, and so is this game when nobody is signed in or it was opened past its launcher
function Stop-Others($State, $Programs, $SignedIn) {
  $root = $State.folder.Substring(0, 3); $own = $State.folder.TrimEnd('\') + '\'
  $before = @($State.before | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_ })
  # the store started this game and it was seen running: it stays, also when the player closes the store or signs out of it
  $seen = $(if (Get-Prop $State 'lastSeenAt') { [DateTime]::Parse([string]$State.lastSeenAt, $null, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime() } else { $null })
  foreach ($p in $Programs) {
    if (-not $p.ExecutablePath -or -not $p.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -or $p.ExecutablePath -match $Helpers -or $p.ExecutablePath -match '\\Steamworks Shared\\') { continue }
    if ($p.ExecutablePath.StartsWith($own, [StringComparison]::OrdinalIgnoreCase) -and ($before -contains [int]$p.ProcessId -or ($seen -and $p.CreationDate.ToUniversalTime() -le $seen) -or ($SignedIn -ne $false -and (Test-ByLauncher $Programs $p) -ne $false))) { continue }
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    if (-not $?) { continue }
    $p.ExecutablePath.Substring(3)
  }
}

# Nothing to say while nothing changes: the PC looks by itself, some times a second, and answers at the moment something happens, at the
# latest after $Seconds. So the end of a game or of a store is known at once, and a game doesn't share its processors with somebody who
# asks all the time. What ends the wait: the game or the store is gone, somebody signed in, a program starts that wasn't there, Windows
# refused one that it hadn't refused before, the black screen is gone, Windows wrote the program rules again, or the one who asked has
# something to say (wake.txt)
$WakeFile = Join-Path $StateDir 'wake.txt'
function Wait-Change([int]$Seconds) {
  $s = Read-State; $w = [Diagnostics.Stopwatch]::StartNew()
  # the start was refused: nothing happens here until the player tries again or leaves, and then wake.txt is there
  if (Get-Prop $s 'error') { while ($w.ElapsedMilliseconds -lt $Seconds * 1000 -and -not (Test-Path -LiteralPath $WakeFile)) { Start-Sleep -Milliseconds 200 }; Remove-Item -LiteralPath $WakeFile -Force -ErrorAction SilentlyContinue; return }
  if (-not $s -or -not (Get-Prop $s 'folder') -or (Get-Prop $s 'cleaned')) { return }
  $programs = Get-Programs
  $known = @{}; foreach ($p in $programs) { $known[[int]$p.ProcessId] = $true }
  $shell = @($programs | Where-Object { $_.ExecutablePath -eq $SeatExe } | ForEach-Object { [int]$_.ProcessId }) + 0 | Select-Object -First 1
  $written = { -join ($RuleKinds | ForEach-Object { [IO.File]::GetLastWriteTimeUtc((Get-RulePath $_)).Ticks }) }; $rules = & $written
  $news = {
    if (Test-Path -LiteralPath $WakeFile) { Remove-Item -LiteralPath $WakeFile -Force -ErrorAction SilentlyContinue; return $true }
    if (($shell -and -not (Test-There $shell)) -or (& $written) -ne $rules) { return $true }
    foreach ($p in [Diagnostics.Process]::GetProcesses()) { if ($p.SessionId -ne 0 -and -not $known.ContainsKey($p.Id)) { return $true } }
    return $false
  }
  # once a second the number of the newest line in Windows' log, and only when that has changed the log itself. What was refused before is
  # only counted, with the next look: something that tries again and again can't keep this PC busy
  $player = Get-Player; $ends = @{}; foreach ($kind in $RefusedIn.Keys) { $ends[$kind] = Get-Prop (Get-Prop (Get-Prop $s 'refusals') 'from') $kind }
  $tried = { try { foreach ($kind in $RefusedIn.Keys) { $end = Get-LogEnd $RefusedIn[$kind][0]; if ($end -ne $ends[$kind]) { $ends[$kind] = $end; if (Read-Refused $s $player -Peek) { return $true } } } } catch { }; return $false }
  if (Get-Prop $s 'lastSeenAt') {
    $game = Select-Running $programs $s.folder | Sort-Object CreationDate | Select-Object -First 1; $back = 900
    if ($game) {
      for ($i = 1; Test-There $game.ProcessId; $i++) { if ($w.ElapsedMilliseconds -ge $Seconds * 1000 -or ($i % 5 -eq 0 -and (& $news)) -or ($i % 9 -eq 0 -and (& $tried))) { return }; Start-Sleep -Milliseconds 100 }
      $s.lastSeenAt = [DateTime]::UtcNow.ToString('o'); Write-State $s; $back = 1500  # the last look may be seconds old
    }
    # one that opens itself again to apply a setting is back in a moment: some new program, and then it is looked at whether it's the game
    $w.Restart()
    while ($w.ElapsedMilliseconds -lt $back) {
      Start-Sleep -Milliseconds 50; $new = @([Diagnostics.Process]::GetProcesses() | Where-Object { -not $known.ContainsKey($_.Id) } | ForEach-Object { $_.Id })
      if ($new.Count) { if (@(Select-Running (Get-Programs) $s.folder).Count) { return }; foreach ($id in $new) { $known[$id] = $true } }
    }
    return
  }
  # between the sign-in and the game the store may ask something, and only its own log says so: looked at every two seconds
  if (-not (Get-Prop $s 'waits')) { $Seconds = [Math]::Min($Seconds, 2) }
  $names = @($LauncherPrograms[[string]$s.launcher] | ForEach-Object { $_ -replace '\.exe$', '' }); $main = @($programs | Where-Object { $LauncherPrograms[[string]$s.launcher] -contains $_.Name } | Sort-Object CreationDate | ForEach-Object { [int]$_.ProcessId }) + 0 | Select-Object -First 1
  $up = { ($main -and (Test-There $main)) -or [bool]@(Get-Process -Name $names -ErrorAction SilentlyContinue | Where-Object { try { -not $_.HasExited } catch { $true } }).Count }
  $wasIn = [bool](Get-Prop $s 'wasIn'); $in = Test-SignedIn $s.launcher $player $programs 0 $wasIn
  for ($i = 1; $w.ElapsedMilliseconds -lt $Seconds * 1000; $i++) {
    Start-Sleep -Milliseconds 100
    if ((Get-Prop $s 'wasUp') -and -not (& $up)) {
      # closed. One that only starts itself again is back in a moment
      if (-not (Get-Prop $s 'goneAt')) { Add-Member -InputObject $s -NotePropertyName goneAt -NotePropertyValue ([DateTime]::UtcNow.ToString('o')) -Force; Write-State $s }
      $w.Restart(); while ($w.ElapsedMilliseconds -lt 600 -and -not (& $up)) { Start-Sleep -Milliseconds 60 }
      return
    }
    if ($i % 3 -eq 0 -and ((Test-SignedIn $s.launcher $player $programs 0 $wasIn) -ne $in -or (& $news))) { return }
    if ($i % 8 -eq 0 -and (& $tried)) { return }
  }
}

function Get-Facts {
  $s = Read-State
  if (-not $s) { return $null }
  # owned: null = the store hasn't said yet. It has to be there from the start: strict mode stops at a value that isn't
  $facts = [ordered]@{ id = [string]$s.id; attempt = [int]$s.attempt; owned = $null; reloads = [int](Get-Prop $s 'reloads') }
  if (Get-Prop $s 'error') { $facts.error = [string]$s.error; return $facts }
  if (Get-Prop $s 'cleaned') { $facts.cleaned = $true; Add-Said $facts $s; return $facts }

  $now = [DateTime]::UtcNow
  $programs = Get-Programs
  $facts.launcherUp = [bool]@($programs | Where-Object { $LauncherPrograms[[string]$s.launcher] -contains $_.Name }).Count
  $player = Get-Player
  $facts.signedIn = Test-SignedIn $s.launcher $player $programs $(if (Get-Prop $s 'empty') { 3 } else { 20 }) ([bool](Get-Prop $s 'wasIn'))
  # the player closed the store or signed out of it: how long ago. A store that restarts itself is back within seconds
  $mark = { param($name, $value) Add-Member -InputObject $s -NotePropertyName $name -NotePropertyValue $value -Force; Write-State $s }
  $past = { param($name) [int]($now - [DateTime]::Parse([string](Get-Prop $s $name), $null, [Globalization.DateTimeStyles]::RoundtripKind)).TotalSeconds }
  if ($facts.launcherUp) { if (-not (Get-Prop $s 'wasUp')) { & $mark 'wasUp' $true }; if (Get-Prop $s 'goneAt') { & $mark 'goneAt' $null } }
  elseif (Get-Prop $s 'wasUp') { if (-not (Get-Prop $s 'goneAt')) { & $mark 'goneAt' $now.ToString('o') }; $facts.launcherGone = & $past 'goneAt' }
  if ($facts.signedIn -eq $true) { if (-not (Get-Prop $s 'wasIn')) { & $mark 'wasIn' $true }; if (Get-Prop $s 'outAt') { & $mark 'outAt' $null } }
  elseif ($facts.signedIn -eq $false -and (Get-Prop $s 'wasIn')) { if (-not (Get-Prop $s 'outAt')) { & $mark 'outAt' $now.ToString('o') }; $facts.signedOut = & $past 'outAt' }
  # what Steam wants to set up first, while they type their password
  $setUp = { try { $still = @(Invoke-SteamSetup (Get-Library -Quick) $s.productId $player 60); if ($still.Count) { Write-Note "Steam's setup, still open for $(Split-Path $s.folder -Leaf): $(($still | ForEach-Object { $_.step }) -join ', ')" } } catch { Write-Note "Steam's setup: $($_.Exception.Message)" } }
  if ($s.launcher -eq 'steam' -and $player -and -not (Get-Prop $s 'setUp')) { & $mark 'setUp' $true; & $setUp; $now = [DateTime]::UtcNow }
  # signed in. First the question to Steam about all its games here; the picked one is only opened after a yes, or when Steam says nothing
  $open = [bool]((Get-Prop $s 'waits') -and $facts.signedIn)
  if ($open -and $s.launcher -eq 'steam') {
    if (-not (Get-Prop $s 'asked')) {
      try { $how = Start-SteamQuestion $s $player (Get-LinkHandler 'steam') } catch { $how = 'none' }
      Add-Member -InputObject $s -NotePropertyName asked -NotePropertyValue $how -Force; Add-Member -InputObject $s -NotePropertyName askedAt -NotePropertyValue $now.ToString('o') -Force; Write-State $s
      Set-Screen 'Steam is checking that you own this game.' (Get-LinkHandler 'steam').exe $s.folder
      $open = $how -eq 'none'
    }
    if ($s.asked -ne 'none') {
      $mine = [string]$s.productId
      for ($i = 0; $i -lt 15; $i++) {
        try { $said = Get-SteamAnswer $s $player (Read-SteamLog $s) } catch { $said = @{ yes = @(); no = @(); all = $false } }
        if ($said.yes -contains $mine -or $said.no -contains $mine) { break }
        Start-Sleep -Milliseconds 300
      }
      $now = [DateTime]::UtcNow
      $since = ($now - [DateTime]::Parse([string]$s.askedAt, $null, [Globalization.DateTimeStyles]::RoundtripKind)).TotalSeconds
      $answered = $said.yes -contains $mine -or $said.no -contains $mine
      if ($answered) {
        $facts.owned = $said.yes -contains $mine; $open = $true  # the rest of the list is read later
        if (-not $facts.owned) { $s.waits = $false; Write-State $s; Set-Screen 'This account does not own the game.'; return $facts }
      } elseif ($since -lt 10) { $open = $false }
      else { Write-Note "Steam didn't answer ($($s.asked))"; if ($s.asked -eq 'command') { [IO.File]::WriteAllText($SteamSilent, (Get-Date).ToString('o')) } }
    }
  }
  if ($open) {
    $s.waits = $false; & $mark 'sentAt' $now.ToString('o')  # first: whatever happens next, this part never runs twice
    $link = Get-Link $s; $handler = Get-LinkHandler $s.launcher
    try { $there = Test-Installed (Get-Library -Quick) $s } catch { $there = $false }
    if (-not $link -or -not $handler -or -not $there -or -not $player) { $facts.error = 'not_installed'; return $facts }
    if (-not (Set-GameRules $s.folder)) { $facts.error = 'not_locked'; return $facts }
    if ($s.launcher -eq 'steam') { & $setUp }  # Steam may have just updated it
    Set-Screen "Starting $(Split-Path $s.folder -Leaf)" $handler.exe $s.folder
    Start-AsPlayer $player $handler.exe (Get-LinkArguments $handler $link)
  }
  if (-not (Get-Prop $s 'waits')) {
    try { $verdict = Get-Verdict $s $player $programs } catch { $verdict = @{ owned = $null; library = $null; owns = $null } }
    if ($null -ne $verdict.owned) { $facts.owned = $verdict.owned; if ($verdict.owned -and $facts.signedIn -ne $false) { Set-Screen 'You own it. Starting your game.' (Get-LinkHandler $s.launcher).exe $s.folder } }
    if ($null -ne $verdict.library) { $facts.library = @($verdict.library) } elseif ($verdict.owns) { $facts.owns = @($verdict.owns) }
    if ($s.launcher -eq 'steam' -and (Get-Prop $s 'asked') -in 'command', 'kit' -and -not (Get-Prop $s 'listSeen')) {
      try { $said = Get-SteamAnswer $s $player (Read-SteamLog $s) } catch { $said = $null }
      if ($said -and $said.all) {
        Write-Note "Steam answered ($($s.asked)): $($said.yes.Count) yes, $($said.no.Count) no"
        $facts.library = @($said.yes); Add-Member -InputObject $s -NotePropertyName listSeen -NotePropertyValue $true -Force; Write-State $s
      }
    }
    if ($s.launcher -eq 'steam') {
      try { $log = Read-SteamLog $s; $asks = Get-SteamAsks $log $s.productId; $yes = Get-SteamVerdict $log $s.productId; $deal = Get-Agreement $s } catch { $log = ''; $asks = $null; $yes = $null; $deal = @{ shown = $null; given = $null } }
      # Steam's launch log still says "waiting for the agreement" when it has long been accepted
      if ($asks -eq 'agreement' -and $deal.given -and $deal.given -ge $deal.shown) { $asks = $null }
      if (-not $asks -and $facts.signedIn -and $facts.owned -ne $false -and $yes -ne $false -and -not @(Select-Game $programs $s.folder).Count -and -not (Get-Prop $s 'lastSeenAt') -and (Test-Stalled $s $log $deal $now)) {
        & $mark 'sentAgain' (1 + [int](Get-Prop $s 'sentAgain')); & $mark 'sentAt' $now.ToString('o')
        $link = Get-Link $s; $handler = Get-LinkHandler 'steam'
        if ($link -and $handler -and $player) { Write-Note "Steam stood still$(if ($deal.given) { ' after the agreement' }): the start was given again ($($s.sentAgain))"; Start-AsPlayer $player $handler.exe (Get-LinkArguments $handler $link) }
      }
      if ($asks) { $facts.asks = $(if ($asks -eq 'installers') { 'setup' } else { $asks }) }
      if ($asks -eq 'installers') { if (-not (Get-Prop $s 'installingAt')) { & $mark 'installingAt' $now.ToString('o') }; $facts.installing = & $past 'installingAt' } elseif (Get-Prop $s 'installingAt') { & $mark 'installingAt' $null }
      if ($null -ne $yes -and $facts.signedIn -ne $false) { $facts.owned = $yes }
    }
    if ($s.launcher -eq 'epic' -and $facts.signedIn -ne $false -and -not @(Select-Game $programs $s.folder).Count) {
      try { if (Get-EpicAsks (Read-EpicLog $player ($programs | Where-Object { $_.Name -eq 'EpicGamesLauncher.exe' } | Sort-Object CreationDate | Select-Object -First 1)) $s.namespace $s.productId $s.appName) { $facts.asks = 'agreement' } } catch { }
      if ($facts.Contains('asks') -and (Get-Prop $s 'told') -ne 'agreement') { & $mark 'told' 'agreement'; Write-Note 'Epic waits for the player to accept an agreement' }
      if ($facts.Contains('asks')) { Set-Screen 'Epic asks you to accept the licence agreement. Press Accept.' (Get-LinkHandler 'epic').exe $s.folder }
    }
  }
  # looked at twice: Windows needs a moment to start the shell again
  $faults = @(Get-SeatFaults $player $programs | Select-Object -Unique)
  if ($faults.Count -and (Get-Prop $s 'fault')) { $facts.broken = $faults; Write-Note "the lock was broken: $($faults -join ', ')" }
  if ([bool]$faults.Count -ne [bool](Get-Prop $s 'fault')) { Add-Member -InputObject $s -NotePropertyName fault -NotePropertyValue ([bool]$faults.Count) -Force; Write-State $s }
  # what Windows refused to the player since the last look
  $new = @(); try { $new = @(Read-Refused $s $player) } catch { Write-Note "what was refused: $($_.Exception.Message)" }
  if ($new.Count) {
    Write-Note "Windows refused to start for the player: $($new -join ', ')"
    # the launcher has just updated the game, so its program is a new one: learn it, and ask once more
    if (@($s.refusals.list | Where-Object { $_.place -eq 'game' }).Count -and -not (Get-Prop $s 'waits') -and -not (Get-Prop $s 'relearned')) {
      Import-Module AppLocker; $known = Read-Known
      if ((Get-KnownPrograms $s.folder $known).updated -and (Set-GameRules $s.folder)) {
        Add-Member -InputObject $s -NotePropertyName relearned -NotePropertyValue $true -Force; Write-State $s
        $link = Get-Link $s; $handler = Get-LinkHandler $s.launcher
        if ($link -and $handler -and $player) { Start-AsPlayer $player $handler.exe (Get-LinkArguments $handler $link) }
      }
    }
  }
  Add-Attempts $facts $s $programs
  $stopped = @(Stop-Others $s $programs $facts.signedIn | Select-Object -Unique)
  if ($stopped.Count) { $facts.blocked = $stopped; Start-Sleep -Milliseconds 300; $programs = Get-Programs }
  # some games hand over to a second store (Battlefield on Steam: the EA app), and that one wants its own sign-in
  $game = @(Select-Running $programs $s.folder).Count -gt 0
  if (-not $game -and -not (Get-Prop $s 'waits') -and $facts.signedIn -ne $false) {
    $second = Get-SecondStore $s.launcher $programs
    if ($second) {
      $facts.second = $second; $facts.asks = 'account'
      if ((Get-Prop $s 'second') -ne $second) { Add-Member -InputObject $s -NotePropertyName second -NotePropertyValue $second -Force; $its = Get-LinkHandler $second; Set-Screen 'One more sign-in for this game.' $(if ($its) { $its.exe } else { '' }) $s.folder }
      Add-Member -InputObject $s -NotePropertyName secondAt -NotePropertyValue $now.ToString('o') -Force; Write-State $s
    } elseif (Get-Prop $s 'second') {
      $facts.second = [string]$s.second
      $facts.secondGone = [int]($now - [DateTime]::Parse([string]$s.secondAt, $null, [Globalization.DateTimeStyles]::RoundtripKind)).TotalSeconds
    }
  }
  # the longest-running program is the game; a crash or update window next to it is not
  $game = Select-Running $programs $s.folder | Sort-Object CreationDate | Select-Object -First 1
  if ($game) {
    $facts.program = $game.ExecutablePath.Substring(3)
    $facts.byLauncher = Test-ByLauncher $programs $game
    $facts.aliveSeconds = [int]($now - $game.CreationDate.ToUniversalTime()).TotalSeconds
    if (-not $s.startedAt) { $s.startedAt = $game.CreationDate.ToUniversalTime().ToString('o') }
    $s.lastSeenAt = $now.ToString('o'); $s.program = $facts.program
    Write-State $s
  } else {
    # some other game: started by mistake, or by someone at the machine
    $root = $s.folder.Substring(0, 3); $own = $s.folder.TrimEnd('\') + '\'
    $other = $programs | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and -not $_.ExecutablePath.StartsWith($own, [StringComparison]::OrdinalIgnoreCase) -and $_.ExecutablePath -notmatch $Helpers -and $_.ExecutablePath -notmatch '\\Steamworks Shared\\' } | Sort-Object CreationDate -Descending | Select-Object -First 1
    if ($other) { $facts.other = $other.ExecutablePath.Substring(3) }
  }
  if (-not $game -and $s.lastSeenAt) {
    $style = [Globalization.DateTimeStyles]::RoundtripKind
    $from = [DateTime]::Parse([string]$s.startedAt, $null, $style); $last = [DateTime]::Parse([string]$s.lastSeenAt, $null, $style)
    $facts.ranSeconds = [int]($last - $from).TotalSeconds
    $facts.goneSeconds = [int]($now - $last).TotalSeconds
  }
  return $facts
}

# ── Only this game may start ─────────────────────────────────────────────────────────────────────────────────────────

# Nothing a player needs, and all of it leads out of the game: desktop, command lines, script hosts, settings, downloads
# Only where Windows keeps them: a game may have a program with the same name (Control.exe)
$Forbidden = @('cmd', 'mshta', 'wscript', 'cscript', 'notepad', 'write', 'mspaint', 'SnippingTool', 'regedt32', 'reg', 'mmc', 'control', 'taskmgr', 'msconfig', 'perfmon', 'resmon', 'eventvwr', 'winver',
  'OpenWith', 'osk', 'magnify', 'narrator', 'utilman', 'certutil', 'bitsadmin', 'curl', 'ftp', 'tftp', 'telnet', 'tar', 'finger', 'mstsc', 'msra', 'quickassist', 'msiexec', 'regsvr32', 'rundll32', 'odbcconf',
  'cmstp', 'msdt', 'pcalua', 'presentationhost', 'xwizard', 'forfiles', 'schtasks', 'at', 'sc', 'net', 'net1', 'netsh', 'nslookup', 'runas', 'wsl', 'bash', 'diskpart', 'format', 'takeown', 'icacls',
  'attrib', 'robocopy', 'xcopy', 'makecab', 'expand', 'extrac32', 'esentutl')
$ForbiddenPlaces = @($Forbidden | ForEach-Object { "%SYSTEM32%\$_.exe" }) + '%WINDIR%\explorer.exe', '%SYSTEM32%\explorer.exe', '%WINDIR%\regedit.exe', '%SYSTEM32%\regedit.exe', '%WINDIR%\notepad.exe', '%WINDIR%\hh.exe', '%WINDIR%\write.exe',
  '%SYSTEM32%\WindowsPowerShell\*', '%SYSTEM32%\OpenSSH\*', '%SYSTEM32%\wbem\wmic.exe', '%WINDIR%\ImmersiveControlPanel\*', '%WINDIR%\Microsoft.NET\*', '%PROGRAMFILES%\PowerShell\*', '%PROGRAMFILES%\Internet Explorer\*', '%PROGRAMFILES%\Microsoft Visual Studio\*', '%PROGRAMFILES%\Windows Kits\*'
$ForbiddenPattern = '^(' + ((@($ForbiddenPlaces) | ForEach-Object {
  $rest = [regex]::Escape(($_ -replace '^%\w+%', '')) -replace '\\\*$', '.+'
  $root = if ($_ -like '%WINDIR%*') { 'C:\\Windows' } elseif ($_ -like '%SYSTEM32%*') { 'C:\\Windows\\(System32|SysWOW64)' } else { 'C:\\Program Files( \(x86\))?' }
  $root + $rest }) -join '|') + ')$'

# Folders under Program Files that a normal user can write to: launchers keep their data there. A program put there must not run
function Get-WritablePlaces {
  $who = 'S-1-1-0', 'S-1-5-11', 'S-1-5-4', 'S-1-5-32-545', 'S-1-2-0'
  $can = { param($path)
    try { $acl = (Get-Acl -LiteralPath $path -ErrorAction Stop).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) } catch { return $true }  # can't tell: treated as writable
    [bool]@($acl | Where-Object { $_.AccessControlType -eq 'Allow' -and $who -contains $_.IdentityReference.Value -and ([int]$_.FileSystemRights -band 0x2) }).Count }
  $look = { param($path, $depth)
    foreach ($d in @(Get-ChildItem -LiteralPath $path -Directory -Force -ErrorAction SilentlyContinue)) {
      if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      if (& $can $d.FullName) { $d.FullName } elseif ($depth -gt 0) { & $look $d.FullName ($depth - 1) }
    } }
  # takes some seconds, and players can't make new ones
  $file = Join-Path $StateDir 'writable.txt'
  if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).LastWriteTime -gt (Get-Date).AddHours(-6)) { return @((Read-Text $file) -split "`n" | Where-Object { $_ }) }
  $found = @(foreach ($root in $env:ProgramFiles, ${env:ProgramFiles(x86)}) { & $look $root 3 })
  [IO.File]::WriteAllText($file, ($found -join "`n"))
  return $found
}

# What the launcher itself says is installed: this changes when it updates the game, and only then may the programs change too
function Get-InstalledVersion([string]$Folder) {
  $marks = New-Object Collections.Generic.List[string]
  $parent = Split-Path $Folder
  if ((Split-Path $parent -Leaf) -eq 'common') {
    foreach ($f in @(Get-ChildItem -LiteralPath (Split-Path $parent) -Filter 'appmanifest_*.acf' -File -ErrorAction SilentlyContinue)) {
      $text = Read-Text $f.FullName
      if ((Get-AcfValue $text 'installdir') -eq (Split-Path $Folder -Leaf)) { $marks.Add("steam $(Get-AcfValue $text 'buildid')") }
    }
  }
  foreach ($i in @(Get-EpicItems | Where-Object { $_.folder -eq $Folder })) { $marks.Add("epic $($i.version)") }
  $ubisoft = Join-Path $Folder 'uplay_install.manifest'
  if (Test-Path -LiteralPath $ubisoft) { $marks.Add("ubisoft $((Get-Item -LiteralPath $ubisoft).LastWriteTimeUtc.ToString('o'))") }
  # Steam's own small programs that Valve didn't sign
  $client = Join-Path (Split-Path $Folder) 'steam.exe'
  if ((Split-Path $Folder -Leaf) -eq 'bin' -and (Test-Path -LiteralPath $client)) { $marks.Add("steam client $((Get-Item -LiteralPath $client).VersionInfo.FileVersion)") }
  return (($marks | Sort-Object) -join '; ')
}

function Read-Known {
  $known = @{}
  if (Test-Path -LiteralPath $ProgramsFile) { try { foreach ($p in (Read-Text $ProgramsFile | ConvertFrom-Json).PSObject.Properties) { $known[$p.Name] = $p.Value } } catch { $known = @{} } }
  return $known
}
function Save-Known($Known) {
  $temp = "$ProgramsFile.tmp"; [IO.File]::WriteAllText($temp, (Write-Json $Known), (New-Object Text.UTF8Encoding($false))); Move-Item -LiteralPath $temp -Destination $ProgramsFile -Force
}

# The programs of a game as they were installed, each by its fingerprint. A player can write to the games disk, so a new or
# changed program only counts when the launcher's own record says that it updated the game; anything else stays out.
function Get-KnownPrograms([string]$Folder, $Known) {
  $key = $Folder.TrimEnd('\').ToLowerInvariant()
  $old = $(if ($Known.ContainsKey($key)) { $Known[$key] } else { $null }); $version = Get-InstalledVersion $Folder
  $trusted = -not $old -or [string]$old.version -cne $version
  $before = @{}; if ($old) { foreach ($f in @($old.files)) { $before[[string]$f.path] = $f } }
  $files = New-Object Collections.Generic.List[object]; $strange = New-Object Collections.Generic.List[string]; $changed = $trusted
  foreach ($f in @(Get-ChildItem -LiteralPath $Folder -Recurse -Force -File -Filter '*.exe' -ErrorAction SilentlyContinue)) {
    $path = $f.FullName.Substring($Folder.TrimEnd('\').Length + 1).ToLowerInvariant(); $time = $f.LastWriteTimeUtc.Ticks.ToString()
    if ($before.ContainsKey($path) -and [string]$before[$path].time -eq $time -and [int64]$before[$path].size -eq $f.Length) { $files.Add($before[$path]); continue }
    try { $print = (Get-AppLockerFileInformation -Path $f.FullName -ErrorAction Stop).Hash.HashDataString } catch { continue }
    if ($trusted -or ($before.ContainsKey($path) -and [string]$before[$path].print -eq $print)) { $files.Add([pscustomobject]@{ path = $path; size = $f.Length; time = $time; print = $print }); $changed = $true } else { $strange.Add($path) }
  }
  $now = [pscustomobject]@{ version = $version; files = $files.ToArray() }
  if ($changed) { $Known[$key] = $now }
  return [pscustomobject]@{ files = $files.ToArray(); strange = $strange.ToArray(); changed = $changed; updated = [bool]($old -and $trusted) }
}

function Update-Programs {
  Import-Module AppLocker
  $library = Get-Library; $known = Read-Known; $n = 0; $odd = @()
  foreach ($g in @((Invoke-Scan).games)) {
    $folder = Join-Path $library.root $g.path
    if (-not (Test-Path -LiteralPath $folder)) { continue }
    $k = Get-KnownPrograms $folder $known; $n += $k.files.Count
    foreach ($x in $k.strange) { $odd += "$($g.path)\$x" }
    if ($k.changed) { Save-Known $known }
  }
  return [ordered]@{ games = $known.Count; programs = $n; strange = @($odd) }
}

# Steam games bring installers for old Microsoft parts and run them at the first start. Some ask for an administrator, and
# then the game never starts for a player. So they are run here, once, as SYSTEM: only what Microsoft or NVIDIA signed, with
# the game's own arguments, and noted where Steam looks for it.
function Invoke-Prepare {
  $library = Get-Library; $shared = "${env:ProgramFiles(x86)}\Steam\steamapps\common\Steamworks Shared"
  $done = New-Object Collections.Generic.List[string]; $left = New-Object Collections.Generic.List[string]; $n = 0
  $value = { param($text, $name) $m = [regex]::Match($text, '"' + $name + '"\s+"((?:[^"\\]|\\.)*)"', 'IgnoreCase'); if ($m.Success) { $m.Groups[1].Value -replace '\\\\', '\' -replace '\\"', '"' } }
  $apps = @{}
  foreach ($a in @(Get-ChildItem -Path "$($library.root)SteamLibrary\steamapps" -Filter 'appmanifest_*.acf' -File -ErrorAction SilentlyContinue)) { $t = Read-Text $a.FullName; $apps[(Get-AcfValue $t 'installdir').ToLowerInvariant()] = Get-AcfValue $t 'appid' }
  $scripts = @(Get-ChildItem -LiteralPath $shared -Recurse -File -Filter 'installscript*.vdf' -ErrorAction SilentlyContinue) +
    @(foreach ($name in '*installscript*.vdf', 'runasadmin.vdf') { Get-ChildItem -LiteralPath "$($library.root)SteamLibrary\steamapps\common" -Recurse -Depth 3 -File -Filter $name -ErrorAction SilentlyContinue })
  foreach ($f in $scripts) {
    $text = Read-Text $f.FullName; $inShared = $f.FullName.StartsWith($shared, [StringComparison]::OrdinalIgnoreCase)
    $game = if ($inShared) { $shared } else { Join-Path "$($library.root)SteamLibrary\steamapps\common" ($f.FullName.Substring("$($library.root)SteamLibrary\steamapps\common\".Length).Split('\')[0]) }
    $app = if ($inShared) { '228980' } else { [string]$apps[(Split-Path $game -Leaf).ToLowerInvariant()] }
    foreach ($b in [regex]::Matches($text, '"([^"{}]+)"\s*\{([^{}]*"process[^"]*"[^{}]*)', 'IgnoreCase')) {
      $name = $b.Groups[1].Value; $body = $b.Groups[2].Value
      if ($name -match 'uninstall|clean') { continue }
      $key = & $value $body 'hasrunkey'; $item = & $value $body 'runkeyname'
      if (-not $item) { $item = $name }
      if (-not $key) { if (-not $app) { continue }; $key = "HKEY_LOCAL_MACHINE\Software\Valve\Steam\Apps\$app" }
      if ($key -notmatch '^HKEY_LOCAL_MACHINE\\software\\Valve\\Steam\\') { continue }  # someone else's own mark: theirs to set
      $note = 'HKLM:\SOFTWARE\WOW6432Node\' + ($key -replace '^HKEY_LOCAL_MACHINE\\software\\', '')
      if ((Get-Reg $note $item) -or (Get-Reg ($note -replace 'WOW6432Node\\', '') $item)) { $n++; continue }
      $label = "$(if ($inShared) { 'Steam' } else { Split-Path $game -Leaf }): $name"
      $ok = $true; $ran = 0
      foreach ($i in 1..4) {
        $exe = & $value $body "process $i"; $arg = & $value $body "command $i"
        if (-not $exe -and $i -eq 1) { $exe = & $value $body 'process'; $arg = & $value $body 'command' }
        if (-not $exe) { continue }
        $exe = $exe -replace '%INSTALLDIR%', $game
        if (Test-Here $exe $name $game) { $ran++; continue }
        if (-not (Test-Path -LiteralPath $exe)) { $ok = $false; continue }
        $sign = Get-AuthenticodeSignature -LiteralPath $exe
        if ($sign.Status -ne 'Valid' -or $sign.SignerCertificate.Subject -notmatch 'O="?(Microsoft Corporation|NVIDIA Corporation|Advanced Micro Devices|Electronic Arts|Ubisoft Entertainment)') { $ok = $false; continue }
        # some look for their settings in the folder they are started from
        $p = if ($arg) { Start-Process -FilePath $exe -ArgumentList $arg -WorkingDirectory (Split-Path $exe) -PassThru -WindowStyle Hidden } else { $null }
        if (-not $p) { $ok = $false; continue }  # without arguments it would ask something, and nobody is there
        if (-not $p.WaitForExit(240000)) { $p.Kill(); $ok = $false; continue }
        if ($p.ExitCode -in 0, 1638, 3010, 5100, 1641) { $ran++ } else { $ok = $false; $label += " (code $($p.ExitCode))" }
      }
      if ($ok -and $ran) { if (-not (Test-Path -LiteralPath $note)) { [void](New-Item -Path $note -Force) }; [void](New-ItemProperty -LiteralPath $note -Name $item -Value 1 -PropertyType DWord -Force); $done.Add($label) } else { $left.Add($label) }
    }
  }
  foreach ($x in @(Invoke-SetupAll $library (Get-Player) 600)) { $left.Add($x) }
  Write-Note "one-time installers: $n were done before, now $($done -join '; '); left to Steam: $($left -join '; ')"
  return [ordered]@{ before = $n; done = @($done); left = @($left) }
}

# What a player may start of the installed programs: the stores, what games need of them, and the seat itself. Everything else
# that is or gets installed here is out of reach (7-Zip alone brings a whole file manager)
$ForPlayers = 'Common Files', 'EA', 'Electronic Arts', 'Epic Games', 'EasyAntiCheat', 'EasyAntiCheat_EOS', 'Microsoft GameInput', 'Nimbuz', 'NVIDIA Corporation', 'Rockstar Games', 'Steam', 'Ubisoft', 'WindowsApps'
# Of Microsoft's own folder only the part that draws the stores' windows. The browser itself is in there too, and stays shut
$FromMicrosoft = 'EdgeWebView'
function Get-NotForPlayers {
  $both = @($env:ProgramFiles, ${env:ProgramFiles(x86)} | Where-Object { $_ })
  $names = @($both | ForEach-Object { Get-ChildItem -LiteralPath $_ -Directory -Force -ErrorAction SilentlyContinue } | Where-Object { $_.Name -ne 'Microsoft' -and $ForPlayers -notcontains $_.Name } | ForEach-Object { $_.Name })
  $inside = @($both | ForEach-Object { Get-ChildItem -LiteralPath (Join-Path $_ 'Microsoft') -Directory -Force -ErrorAction SilentlyContinue } | Where-Object { $FromMicrosoft -notcontains $_.Name } | ForEach-Object { "Microsoft\$($_.Name)" })
  @($names + $inside | Sort-Object -Unique)
}

# Windows' own rules (AppLocker). For players: Windows without the tools above, installed programs except in folders they can
# write to (from there only Valve's own signed ones: Steam lives in such a folder), and from the library only the programs
# this one game was installed with. Without a folder, nothing from the library. Administrators and services aren't bound by them.
$AppsForPlayers = 'Microsoft.XboxIdentityProvider', 'Microsoft.Xbox.TCUI', 'Microsoft.GamingServices', 'Microsoft.AV1VideoExtension', 'Microsoft.AVCEncoderVideoExtension', 'Microsoft.HEIFImageExtension', 'Microsoft.HEVCVideoExtension', 'Microsoft.MPEG2VideoExtension', 'Microsoft.VP9VideoExtensions', 'Microsoft.WebMediaExtensions', 'Microsoft.WebpImageExtension', 'Microsoft.RawImageExtension'
function Get-GameRules([string]$Folder, [string]$Mode = 'Enabled', $Files = $null, $Writable = @(), [string]$Player = '') {
  $x = { param($t) [Security.SecurityElement]::Escape($t) }
  $place = { param($t) '<FilePathCondition Path="{0}" />' -f (& $x $t) }
  $rule = { param($name, $sid, $act, $conditions, $except)
    $kind = if ($conditions -match '^<FileHash') { 'FileHashRule' } elseif ($conditions -match '^<FilePublisher') { 'FilePublisherRule' } else { 'FilePathRule' }
    '<{0} Id="{1}" Name="Nimbuz: {2}" Description="" UserOrGroupSid="{3}" Action="{4}"><Conditions>{5}</Conditions>{6}</{0}>' -f $kind, [guid]::NewGuid(), (& $x $name), $sid, $act, $conditions, $(if ($except) { "<Exceptions>$except</Exceptions>" }) }
  # places in Windows a player can write to: a program put there must not run
  $inWindows = '%WINDIR%\Temp\*', '%WINDIR%\Tasks\*', '%WINDIR%\tracing\*', '%SYSTEM32%\Tasks\*', '%SYSTEM32%\spool\drivers\color\*', '%SYSTEM32%\Microsoft\Crypto\RSA\MachineKeys\*'
  $rules = @(
    (& $rule 'Windows' 'S-1-1-0' 'Allow' (& $place '%WINDIR%\*') (-join ($inWindows | ForEach-Object { & $place $_ }))),
    (& $rule 'installed programs' 'S-1-1-0' 'Allow' (& $place '%PROGRAMFILES%\*') (-join (@($Writable) | Where-Object { $_ } | ForEach-Object { & $place "$_\*" }))),
    (& $rule 'Steam' 'S-1-1-0' 'Allow' '<FilePublisherCondition PublisherName="O=VALVE CORP., L=BELLEVUE, S=WASHINGTON, C=US" ProductName="*" BinaryName="*"><BinaryVersionRange LowSection="*" HighSection="*" /></FilePublisherCondition>' ''),
    (& $rule 'administrators' 'S-1-5-32-544' 'Allow' (& $place '*') ''),
    (& $rule 'services' 'S-1-5-18' 'Allow' (& $place '*') '')
  )
  $prints = { param($list) '<FileHashCondition>' + (-join (@($list) | ForEach-Object { '<FileHash Type="SHA256" Data="{0}" SourceFileName="{1}" SourceFileLength="{2}" />' -f $_.print, (& $x (Split-Path $_.path -Leaf)), $_.size })) + '</FileHashCondition>' }
  if (@($SteamFiles).Count) { $rules += & $rule 'Steam, not signed by Valve' 'S-1-1-0' 'Allow' (& $prints $SteamFiles) '' }
  if ($Folder) {
    if ($null -eq $Files) { $rules += & $rule 'the game of this session' 'S-1-1-0' 'Allow' (& $place ($Folder.TrimEnd('\') + '\*')) '' }
    elseif (@($Files).Count) {
      $rules += & $rule 'the game of this session' 'S-1-1-0' 'Allow' (& $prints $Files) ''
    }
  }
  if ($Player) {
    # Steam's Remote Play and its VR and recording helpers: they bring in games that aren't on this machine
    foreach ($name in 'streaming_client.exe', 'bin\streaming_client.exe', 'steamapps\common\SteamVR\*') { $rules += & $rule "not for players: Steam $name" $Player 'Deny' (& $place "%PROGRAMFILES%\Steam\$name") '' }
    foreach ($name in Get-NotForPlayers) { $rules += & $rule "not for players: $name" $Player 'Deny' (& $place "%PROGRAMFILES%\$name\*") '' }
    foreach ($path in $ForbiddenPlaces) { $rules += & $rule "not for players: $path" $Player 'Deny' (& $place $path) '' }
  }
  # Scripts and installers: never for a player, only for Windows' own services and for us
  $ours = -join @((& $rule 'administrators' 'S-1-5-32-544' 'Allow' (& $place '*') ''), (& $rule 'services' 'S-1-5-18' 'Allow' (& $place '*') ''))
  # Windows apps: the parts of Windows itself, and what games need to sign in with Xbox. Not Settings, not a file window
  $app = { param($publisher, $product) '<FilePublisherCondition PublisherName="CN={0}, O=MICROSOFT CORPORATION, L=REDMOND, S=WASHINGTON, C=US" ProductName="{1}" BinaryName="*"><BinaryVersionRange LowSection="*" HighSection="*" /></FilePublisherCondition>' -f $publisher, $product }
  $apps = @(& $rule 'parts of Windows' 'S-1-1-0' 'Allow' (& $app 'MICROSOFT WINDOWS' '*') (-join ('WINDOWS.IMMERSIVECONTROLPANEL', 'MICROSOFTWINDOWS.CLIENT.FILEEXP', 'WINDOWS.PRINTDIALOG', 'MICROSOFT.WINDOWS.PRINTQUEUEACTIONCENTER' | ForEach-Object { & $app 'MICROSOFT WINDOWS' $_ })))
  foreach ($name in $AppsForPlayers) { $apps += & $rule "app: $name" 'S-1-1-0' 'Allow' (& $app 'MICROSOFT CORPORATION' $name.ToUpperInvariant()) '' }
  $set = { param($type, $list) '<RuleCollection Type="{0}" EnforcementMode="{1}">{2}</RuleCollection>' -f $type, $Mode, (-join $list) }
  '<AppLockerPolicy Version="1">' + (& $set 'Exe' $rules) + (& $set 'Script' $ours) + (& $set 'Msi' (& { [regex]::Replace($ours, 'Id="[0-9a-fA-F-]{36}"', { 'Id="' + [guid]::NewGuid() + '"' }) })) + (& $set 'Appx' $apps) + '</AppLockerPolicy>'
}

# Windows only stores the rules; this task turns them into something that blocks. It's switched off on some installations.
# True once the rules in force are exactly these (rule ids of each kind) and Windows has said so after it wrote the last of them.
# Its message alone isn't enough: it comes twice, and the first time only a part of the files is new. On a busy PC more than a
# second lies between the two
function Wait-Rules($Want, [int]$Seconds = 30) {
  $task = @{ TaskPath = '\Microsoft\Windows\AppID\'; TaskName = 'PolicyConverter' }
  [void](Enable-ScheduledTask @task -ErrorAction Stop)
  Start-ScheduledTask @task -ErrorAction Stop
  $w = [Diagnostics.Stopwatch]::StartNew()
  while ($w.ElapsedMilliseconds -lt $Seconds * 1000) {
    Start-Sleep -Milliseconds 120
    try {
      $there = $true; $written = [DateTime]::MinValue
      foreach ($kind in $RuleKinds) {
        $at = [IO.File]::GetLastWriteTime((Get-RulePath $kind)); if ($at -gt $written) { $written = $at }
        $f = Read-RuleFile $kind; if (-not $f.blocks -or (@($f.ids | Sort-Object) -join ' ') -cne (@($Want[$kind] | Sort-Object) -join ' ')) { $there = $false; break }
      }
      # the message of this writing, or a later one; the two clocks are the same, but not to the millisecond
      if ($there -and (Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-AppLocker/EXE and DLL'; Id = 8001; StartTime = $written.AddMilliseconds(-20) } -MaxEvents 1 -ErrorAction SilentlyContinue)) { return $true }
    } catch { }  # being written at this moment
  }
  return $false
}
# The rule ids of each kind in our own file
function Get-RuleIds([string]$Xml) {
  $ids = @{}; foreach ($kind in $RuleKinds) { $ids[$kind] = @() }
  foreach ($c in ([xml]$Xml).SelectNodes('/AppLockerPolicy/RuleCollection')) { $ids[$c.GetAttribute('Type')] = @($c.ChildNodes | ForEach-Object { $_.GetAttribute('Id').ToLowerInvariant() }) }
  return $ids
}

# Switches the rules on. False = they aren't in force, and then no game is opened
function Set-GameRules([string]$Folder) {
  try {
    [void][IO.Directory]::CreateDirectory($StateDir)
    $file = Join-Path $StateDir 'rules.xml'
    Import-Module AppLocker -ErrorAction Stop
    $files = $null
    if ($Folder) {
      $known = Read-Known; $k = Get-KnownPrograms $Folder $known
      if ($k.changed) { Save-Known $known }
      $files = $k.files
      if ($k.strange.Count) { Write-Note "programs in $(Split-Path $Folder -Leaf) that no update brought, so they stay blocked: $($k.strange -join ', ')" }
    }
    $player = Get-Player
    $bin = "${env:ProgramFiles(x86)}\Steam\bin"
    if (Test-Path -LiteralPath $bin) {
      $known = Read-Known; $own = Get-KnownPrograms $bin $known
      if ($own.changed) { Save-Known $known }
      $script:SteamFiles = @($own.files)
    }
    $rules = Get-GameRules $Folder 'Enabled' $files @(Get-WritablePlaces) $(if ($player -and (Test-SeatOn $player)) { $player.sid } else { '' })
    # exactly these are in force already, and nobody has touched them since
    $print = Join-Path $StateDir 'rules.print'; $bare = { param($t) [regex]::Replace([string]$t, 'Id="[0-9a-fA-F-]{36}"', '') }
    if ((Test-Path -LiteralPath $file) -and (& $bare (Read-Text $file)) -ceq (& $bare $rules) -and (Test-Rules 0)) { return $true }
    [IO.File]::WriteAllText($file, $rules)
    Remove-Item -LiteralPath $print -Force -ErrorAction SilentlyContinue  # whatever happens now: the old ones don't count any more
    Set-AppLockerPolicy -XmlPolicy $file -ErrorAction Stop
    & "$env:SystemRoot\System32\sc.exe" config AppIDSvc start= auto | Out-Null
    if ((Get-Service AppIDSvc).Status -ne 'Running') { Start-Service AppIDSvc -ErrorAction Stop }
    if (-not (Wait-Rules (Get-RuleIds $rules)) -or (Get-Service AppIDSvc).Status -ne 'Running') { Write-Note 'rules: Windows did not put them in force'; return $false }
    [IO.File]::WriteAllText($print, (Get-RulesPrint))
    return $true
  } catch { Write-Note "rules: $($_.Exception.Message)"; return $false }
}
function Clear-GameRules {
  Import-Module AppLocker
  $file = Join-Path $env:TEMP 'nimbuz-no-rules.xml'
  [IO.File]::WriteAllText($file, '<AppLockerPolicy Version="1" />')
  try { Set-AppLockerPolicy -XmlPolicy $file; [void](Enable-ScheduledTask -TaskPath '\Microsoft\Windows\AppID\' -TaskName PolicyConverter); Start-ScheduledTask -TaskPath '\Microsoft\Windows\AppID\' -TaskName PolicyConverter; Start-Sleep -Seconds 3 } finally { Remove-Item -LiteralPath $file -ErrorAction SilentlyContinue }
}

# ── The player's screen: the game, and nothing else ──────────────────────────────────────────────────────────────────

function Write-Note([string]$Text) {
  try { $f = Join-Path $StateDir 'notes.log'; if ((Test-Path -LiteralPath $f) -and (Get-Item -LiteralPath $f).Length -gt 500000) { Remove-Item -LiteralPath $f }; [IO.File]::AppendAllText($f, "$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss')) $Text`r`n") } catch { }
}
# What is really in force: the files Windows' driver works from, one for each kind of program. In each: whether the rules block or
# only watch, every rule with its id, its condition and its name, and the list of permissions that decides in the end
$RuleKinds = 'Exe', 'Script', 'Msi', 'Appx'
function Get-RulePath([string]$Kind) { "$env:SystemRoot\System32\AppLocker\$Kind.AppLocker" }
function Read-RuleFile([string]$Kind) {
  $b = [IO.File]::ReadAllBytes((Get-RulePath $Kind)); $int = { param($at) [BitConverter]::ToInt32($b, $at) }
  if ($b.Length -lt 36 -or (& $int 0) -ne 0x46507041) { throw 'not a rule file' }
  $from = & $int 8; $n = & $int 12; $sd = & $int 16; $ids = New-Object Collections.Generic.List[string]; $rules = New-Object Collections.Generic.List[string]; $list = New-Object Collections.Generic.List[string]
  for ($i = 0; $i -lt $n; $i++) {
    $e = $from + 28 * $i; $part = foreach ($o in 0, 16, 8) { [Text.Encoding]::Unicode.GetString($b, [BitConverter]::ToInt32($b, $e + $o), [BitConverter]::ToInt32($b, $e + $o + 4)) }
    $rules.Add($part -join '|')
    if ($part[0] -match '^[0-9a-fA-F-]{36}$') { $ids.Add($part[0].ToLowerInvariant()) }  # two more are Windows' own, in every file
  }
  $at = $sd + [BitConverter]::ToInt32($b, $sd + 16); $entries = [BitConverter]::ToUInt16($b, $at + 4); $at += 8; $order = ''
  for ($i = 0; $i -lt $entries; $i++) {
    $size = [BitConverter]::ToUInt16($b, $at + 2); $type = if ($b[$at] -in 1, 6, 10, 12) { 'no' } else { 'yes' }
    if (-not $order.EndsWith($type)) { $order += " $type" }  # a "no" only counts while it stands before every "yes"
    $list.Add([BitConverter]::ToString($b, $at, $size)); $at += $size
  }
  [pscustomobject]@{ blocks = (& $int 24) -eq 1; ids = $ids.ToArray(); rules = $rules.ToArray(); list = $list.ToArray(); order = $order }
}
# Windows writes these files again whenever it renews its policies, and not always in the same order: their bytes say nothing, what is
# in them does. The store it makes them from counts as well. 'none' = one is missing or can't be read
function Get-RulesPrint {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $store = foreach ($kind in $RuleKinds) {
      $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey("SOFTWARE\Policies\Microsoft\Windows\SrpV2\$kind"); if (-not $key) { return 'none' }
      try { $names = $key.GetSubKeyNames(); [Array]::Sort($names, [StringComparer]::OrdinalIgnoreCase); "$kind $($key.GetValue('EnforcementMode'))"; foreach ($name in $names) { $one = $key.OpenSubKey($name); "$($name.ToLowerInvariant()) $($one.GetValue('Value'))"; $one.Dispose() } } finally { $key.Dispose() }
    }
    $all = foreach ($kind in $RuleKinds) { $f = Read-RuleFile $kind; $a = $f.rules; $z = $f.list; [Array]::Sort($a, [StringComparer]::Ordinal); [Array]::Sort($z, [StringComparer]::Ordinal); "$kind $($f.blocks)$($f.order)`n$($a -join "`n")`n$($z -join "`n")" }
    return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes((@($all) + @($store)) -join "`n"))).Replace('-', '')
  } catch { return 'none' } finally { $sha.Dispose() }
}
# Are our rules in force? Windows may be writing them again at this very moment, so a "no" is looked at for two more seconds
function Test-Rules([int]$Patience = 2000) {
  $file = Join-Path $StateDir 'rules.print'; $w = [Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    if ((Get-Service AppIDSvc).Status -eq 'Running' -and (Test-Path -LiteralPath $file)) {
      $want = (Read-Text $file).Trim(); $is = Get-RulesPrint
      if ($want.Length -eq 64 -and $is -ceq $want) { return $true }
      # from the helper before this one, which compared bytes: taken over once if they still fit, so that no session ends when it is replaced
      if ($want.Length -eq 96 -and $is -ne 'none' -and (-join ($RuleKinds | ForEach-Object { (Get-FileHash -LiteralPath (Get-RulePath $_) -Algorithm SHA256).Hash.Substring(0, 24) })) -ceq $want) { [IO.File]::WriteAllText($file, $is); return $true }
    }
    if ($w.ElapsedMilliseconds -ge $Patience) { return $false }
    Start-Sleep -Milliseconds 150
  }
}
function Test-SeatOn($Player) { return [string](Get-Reg "Registry::HKEY_USERS\$($Player.sid)\Software\Microsoft\Windows\CurrentVersion\Policies\System" 'Shell') -eq "`"$SeatExe`"" }

# Between two players: whatever has no place here goes, and the shell comes back
function Repair-Seat($Player) {
  $programs = Get-Programs
  foreach ($p in $programs) {
    if ($p.ExecutablePath -notmatch $ForbiddenPattern) { continue }
    $who = try { (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop).Sid } catch { $null }
    if ($who -eq $Player.sid) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  if (-not @($programs | Where-Object { $_.ExecutablePath -eq $SeatExe }).Count) { Start-AsPlayer $Player $SeatExe $null }
  for ($i = 0; $i -lt 10 -and @(Get-SeatFaults $Player (Get-Programs) | Where-Object { $_ -ne 'rules' }).Count; $i++) { Start-Sleep -Milliseconds 500 }
}

# The sentence on the black screen, and what it may bring back when its window is gone
function Set-Screen([string]$Text, [string]$Launcher = '', [string]$Folder = '') {
  if (-not (Test-Path -LiteralPath (Split-Path $SeatNow))) { return }
  try { [IO.File]::WriteAllText($SeatNow, "$Text`n$Launcher`n$Folder", (New-Object Text.UTF8Encoding($false))) } catch { }
}

# What is wrong with the lock right now. Nothing = it holds
function Get-SeatFaults($Player, $Programs) {
  if (-not $Player -or -not (Test-SeatOn $Player)) { return }
  $shells = @($Programs | Where-Object { $_.ExecutablePath -eq $SeatExe })
  if (-not $shells.Count) { 'shell' }
  if (-not (Test-Rules)) { 'rules' }
  if ((Get-Service mpssvc).Status -ne 'Running' -or @('DomainProfile', 'StandardProfile', 'PublicProfile' | Where-Object { (Get-Reg "$FirewallPolicy\$_" 'EnableFirewall') -eq '0' }).Count) { 'firewall' }
  $session = $(if ($shells.Count) { $shells[0].SessionId } else { @($Programs | Where-Object { $_.Name -eq 'sihost.exe' } | ForEach-Object { $_.SessionId }) + -1 | Select-Object -First 1 })
  foreach ($p in $Programs) {
    if ($p.SessionId -ne $session -or $p.ExecutablePath -notmatch $ForbiddenPattern) { continue }
    $who = try { (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop).Sid } catch { $null }  # ours run as SYSTEM
    if ($who -eq $Player.sid) { $p.Name }
  }
}

# ── What the player tried ────────────────────────────────────────────────────────────────────────────────────────────

# Windows writes down every program that its rules refuse, and who tried to start it. Counted here per session and said with every answer,
# because this PC forgets everything afterwards. Only the file's name, what kind of folder it lies in, who tried, how often: never a
# path, a command line, a window's title or anything about an account. What it means is decided by the backend (attempts.rules.ts).
# None of this may ever stop a session: whatever fails here is left out
$RefusedIn = [ordered]@{ exe = @('Microsoft-Windows-AppLocker/EXE and DLL', 8004); app = @('Microsoft-Windows-AppLocker/Packaged app-Execution', 8022) }
$MostRefused = 40
# The number of the newest line in one of these logs
function Get-LogEnd([string]$Log) { $i = [Diagnostics.Eventing.Reader.EventLogSession]::GlobalSession.GetLogInformation($Log, [Diagnostics.Eventing.Reader.PathType]::LogName); return [Math]::Max([int64]0, [int64]$i.OldestRecordNumber + [int64]$i.RecordCount - 1) }
# From here on it counts. What was refused before belongs to the start of Windows. A log that can't be read: nothing is counted from it
function New-Refusals {
  $from = [ordered]@{}; foreach ($kind in $RefusedIn.Keys) { $from[$kind] = $(try { Get-LogEnd $RefusedIn[$kind][0] } catch { [int64]::MaxValue }) }
  return [pscustomobject]@{ from = [pscustomobject]$from; list = @(); more = 0 }
}
function Get-PlaceOf([string]$Path, $Player, [string]$Folder) {
  $p = $Path -replace '^\\\?\?\\', '' -replace '^(\\SystemRoot|%WINDIR%)\\', "$env:SystemRoot\" -replace '^%SYSTEM32%\\', "$env:SystemRoot\System32\" -replace '^%OSDRIVE%\\', "$env:SystemDrive\" -replace '^%PROGRAMFILES%\\', "$env:ProgramFiles\"
  $home_ = Get-Reg "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($Player.sid)" 'ProfileImagePath'
  $in = { param($dir) $dir -and $p.StartsWith($dir.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase) }
  if ((& $in "$home_\AppData\Local\Temp") -or (& $in "$env:SystemRoot\Temp")) { return 'temp' }
  if (& $in "$home_\AppData") { return 'appdata' }
  # where people keep their files. Everything else in there is made by programs
  if (& $in $home_) { return $(if ($p.Substring($home_.Length) -match '^\\(Desktop|Documents|Downloads|Pictures|Music|Videos)\\') { 'user' } else { 'appdata' }) }
  if (& $in $env:SystemRoot) { return 'system' }
  if ((& $in $env:ProgramFiles) -or (& $in ${env:ProgramFiles(x86)})) { return 'programs' }
  if (& $in $Folder) { return 'game' }
  if (& $in $Folder.Substring(0, 3)) { return 'library' }
  return 'other'
}
# Adds what is new to the state, and returns the files that were refused for the first time in this session. -Peek: only whether there is one,
# and nothing is read twice for that
$Peeked = @{}; $TriedBy = @{}
function Read-Refused($State, $Player, [switch]$Peek) {
  $r = Get-Prop $State 'refusals'; if (-not $r -or -not $Player) { return }
  $list = New-Object Collections.Generic.List[object]; foreach ($x in @($r.list)) { if ($x) { $list.Add($x) } }
  if ($Peek -and $list.Count -ge $MostRefused) { return $false }
  $from = $r.from; $more = [int]$r.more; $moved = $false; $new = New-Object Collections.Generic.List[string]; $places = @{}
  foreach ($kind in $RefusedIn.Keys) {
    $last = [int64]$from.$kind; if ($last -eq [int64]::MaxValue) { continue }
    if ($Peek) { $last = [Math]::Max($last, [int64]$Peeked[$kind]) }
    $reader = $null
    try {
      # opening a log is what costs, and most of the time nothing was written
      $end = Get-LogEnd $RefusedIn[$kind][0]; if ($end -le $last) { continue }
      $reader = New-Object Diagnostics.Eventing.Reader.EventLogReader (New-Object Diagnostics.Eventing.Reader.EventLogQuery $RefusedIn[$kind][0], ([Diagnostics.Eventing.Reader.PathType]::LogName), "*[System[EventID=$($RefusedIn[$kind][1]) and EventRecordID>$last]]")
      for ($n = 0; $n -lt 400; $n++) {
        $e = $reader.ReadEvent(); if (-not $e) { $last = [Math]::Max($last, $end); $moved = $true; break }
        try {
          $last = [int64]$e.RecordId; $moved = $true
          $d = ([xml]$e.ToXml()).DocumentElement; $v = { param($name) $x = $d.SelectSingleNode("//*[local-name()='$name']"); if ($x) { $x.InnerText.Trim() } else { '' } }
          if ((& $v 'TargetUser') -ne $Player.sid) { continue }
          $path = $(if ($kind -eq 'app') { & $v 'Package' } else { & $v 'FullFilePath' }); if (-not $path) { $path = & $v 'FilePath' }; if (-not $path) { continue }
          $place = $places[$path]; if (-not $place) { $place = $(if ($kind -eq 'app') { 'app' } else { Get-PlaceOf $path $Player ([string]$State.folder) }); $places[$path] = $place }
          $name = ($path -split '[\\/]')[-1].ToLowerInvariant(); if ($name.Length -gt 80) { $name = $name.Substring(0, 80) }
          $had = $null; foreach ($x in $list) { if ($x.program -ceq $name -and $x.place -ceq $place) { $had = $x; break } }
          if ($had) { if (-not $Peek) { $had.times = [int]$had.times + 1 }; continue }
          # who tried: the event has its number. Looked up at once, it may be gone a moment later
          $by = [string]$TriedBy["$kind $last"]; if (-not $by) { try { $p = Get-Process -Id $e.ProcessId -ErrorAction Stop; if ($p.StartTime -le $e.TimeCreated) { $by = "$($p.ProcessName).exe".ToLowerInvariant() } } catch { } }
          if ($Peek) { $TriedBy["$kind $last"] = $by; return $true }
          if ($list.Count -ge $MostRefused) { $more++; continue }
          $signer = & $v 'Fqbn'  # Windows has checked it
          $list.Add([pscustomobject]@{ program = $name; place = $place; times = 1; by = $by; signed = [bool]($signer -and $signer -ne '-') }); $new.Add($path)
        } finally { $e.Dispose() }
      }
    } catch {
      # the other log still counts
      if (-not $Peek -and -not (Get-Prop $State 'refusedUnread')) { Add-Member -InputObject $State -NotePropertyName refusedUnread -NotePropertyValue $true -Force; $moved = $true; Write-Note "what was refused can't be read: $($_.Exception.Message)" }
    } finally { if ($reader) { $reader.Dispose() } }
    if ($Peek) { $Peeked[$kind] = $last } else { $from.$kind = $last }
  }
  if ($Peek) { return $false }
  if ($moved) { Add-Member -InputObject $State -NotePropertyName refusals -NotePropertyValue ([pscustomobject]@{ from = $from; list = $list.ToArray(); more = $more }) -Force; Write-State $State }
  return $new.ToArray()
}

# Two more things, which only an administrator could do: another stream program than the one this PC was started with, and another time.
# No player is one. Whoever becomes one anyway can hide this as well, so it is a hint and no protection
$StreamFile = Join-Path $StateDir 'stream.json'
function Get-Print([string]$Path) { $h = [Security.Cryptography.SHA256]::Create(); $s = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite, Delete'); try { return [BitConverter]::ToString($h.ComputeHash($s)).Replace('-', '') } finally { $s.Dispose(); $h.Dispose() } }
function Get-StreamPath($Programs) { $Programs | Where-Object { $_.Name -eq 'NimbusStreamServer.exe' -and $_.ExecutablePath } | Select-Object -First 1 -ExpandProperty ExecutablePath }
# When this PC gets ready, with nobody here yet: as it came from the shared Windows
function Save-Stream {
  $path = Get-StreamPath (Get-Programs); if (-not $path) { return }; $f = New-Object IO.FileInfo $path
  [IO.File]::WriteAllText($StreamFile, (Write-Json ([ordered]@{ path = $path; size = $f.Length; time = [string]$f.LastWriteTimeUtc.Ticks; print = Get-Print $path })))
}
# Mostly only its place, size and time are compared; the file itself is read when one of them differs, and once when the session is over
function Get-StreamChange($Programs, [switch]$Full) {
  if (-not (Test-Path -LiteralPath $StreamFile)) { return }
  $was = Read-Text $StreamFile | ConvertFrom-Json; $path = Get-StreamPath $Programs; if (-not $path) { $path = [string]$was.path }; $f = New-Object IO.FileInfo $path
  if (-not $Full -and $path -eq $was.path -and $f.Length -eq [int64]$was.size -and [string]$f.LastWriteTimeUtc.Ticks -eq [string]$was.time) { return }
  $is = Get-Print $path; if ($is -ne [string]$was.print) { return [ordered]@{ from = ([string]$was.print).Substring(0, 16); to = $is.Substring(0, 16) } }
}
# The time of day against the counter that only ever goes forward. Windows corrects its clock by a second or two, never by minutes
function Get-Boot($Programs) { $w = $Programs | Where-Object { $_.Name -eq 'wininit.exe' } | Select-Object -First 1; return "$($w.ProcessId) $($w.CreationDate.ToUniversalTime().Ticks)" }
function New-Clock($Programs) { try { return [pscustomobject]@{ wall = [string][DateTime]::UtcNow.Ticks; up = [string][Diagnostics.Stopwatch]::GetTimestamp(); boot = Get-Boot $Programs } } catch { return $null } }
function Get-ClockJump($State, $Programs) {
  $c = Get-Prop $State 'clock'; if (-not $c -or (Get-Boot $Programs) -ne [string]$c.boot) { return 0 }  # Windows itself started again: so did the counter
  return [int64](([DateTime]::UtcNow.Ticks - [int64]$c.wall) / 1e7 - ([Diagnostics.Stopwatch]::GetTimestamp() - [int64]$c.up) / [Diagnostics.Stopwatch]::Frequency)
}
# What was said when the session ended, once more: that answer may have got lost
function Add-Said($Facts, $State) { foreach ($name in 'refused', 'streamChanged') { $said = Get-Prop $State $name; if ($null -ne $said) { $Facts[$name] = $said } } }
function Add-Attempts($Facts, $State, $Programs, [switch]$Full) {
  try { $r = Get-Prop $State 'refusals'; if ($r -and (@($r.list).Count -or [int]$r.more)) { $Facts['refused'] = [ordered]@{ list = @($r.list); more = [int]$r.more } } } catch { }
  # the other two can wait: about one look in a minute, and the last one of a session
  if (-not $Full -and [DateTime]::UtcNow.Second -ge 10) { return }
  try { $x = Get-StreamChange $Programs -Full:$Full; if ($x) { $Facts['streamChanged'] = $x } } catch { }
  # with the time it is here now: Windows may have put its clock right, and only the backend can tell
  try { $j = Get-ClockJump $State $Programs; if ([Math]::Abs($j) -ge 120) { $Facts['clockJump'] = [ordered]@{ seconds = $j; now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } } } catch { }
}

# Pages a launcher may open: to sign in with the store itself, or with Google, Apple, Xbox, PlayStation, Nintendo, Facebook
$SignInPages = @('epicgames.com', 'unrealengine.com', 'steampowered.com', 'steamcommunity.com', 'ubisoft.com', 'ubi.com', 'ea.com', 'rockstargames.com', 'accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'idmsa.apple.com',
  'login.live.com', 'account.live.com', 'login.microsoftonline.com', 'sisu.xboxlive.com', 'account.sony.com', 'account.sonyentertainmentnetwork.com', 'accounts.nintendo.com', 'www.facebook.com/login', 'www.facebook.com/dialog', 'www.facebook.com/v*',
  'hcaptcha.com', 'arkoselabs.com', 'funcaptcha.com', 'www.google.com/recaptcha', 'recaptcha.net')
$FirewallPolicy = 'HKLM:\SOFTWARE\Policies\Microsoft\WindowsFirewall'
$PrivateNets = '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'

function Get-SeatPolicies {
  $system = 'Software\Microsoft\Windows\CurrentVersion\Policies\System'; $explorer = 'Software\Microsoft\Windows\CurrentVersion\Policies\Explorer'; $edge = 'Software\Policies\Microsoft\Edge'
  , @($system, 'Shell', "`"$SeatExe`"", 'String')
  foreach ($n in 'DisableTaskMgr', 'DisableRegistryTools', 'DisableLockWorkstation', 'DisableChangePassword') { , @($system, $n, 1, 'DWord') }
  # open and save windows of launchers: no drives to look into
  foreach ($n in 'NoDrives', 'NoViewOnDrive') { , @($explorer, $n, 0x3FFFFFF, 'DWord') }
  foreach ($n in 'NoRun', 'NoWinKeys', 'NoControlPanel', 'NoFolderOptions', 'NoLogoff', 'NoClose', 'NoViewContextMenu', 'NoNetHood', 'NoFileUrl') { , @($explorer, $n, 1, 'DWord') }
  , @('Software\Policies\Microsoft\Windows\System', 'DisableCMD', 2, 'DWord')
  # extras of Windows that would start, be refused and say so on the screen; and no box when a game crashes
  , @('Software\Microsoft\Windows\CurrentVersion\CrossDeviceResume\Configuration', 'IsResumeAllowed', 0, 'DWord')
  , @('Software\Microsoft\Windows\Windows Error Reporting', 'DontShowUI', 1, 'DWord')
  # the browser only signs people in
  $i = 0; foreach ($page in '*', 'file://*', 'edge://settings', 'edge://flags', 'edge://downloads', 'edge://extensions', 'edge://history', 'edge://net-internals', 'edge://policy', 'view-source:*', 'javascript://*') { $i++; , @("$edge\URLBlocklist", "$i", $page, 'String') }
  $i = 0; foreach ($page in $SignInPages) { $i++; , @("$edge\URLAllowlist", "$i", $page, 'String') }
  foreach ($v in @(@('DownloadRestrictions', 3), @('AllowFileSelectionDialogs', 0), @('DeveloperToolsAvailability', 2), @('InPrivateModeAvailability', 2), @('BrowserSignin', 0), @('PasswordManagerEnabled', 0), @('HideFirstRunExperience', 1), @('PrintingEnabled', 0), @('BrowserAddProfileEnabled', 0), @('BrowserGuestModeEnabled', 0))) { , @($edge, $v[0], $v[1], 'DWord') }
}

function Install-Seat {
  $player = Get-Player
  if (-not $player) { throw 'nobody is signed in on this machine' }
  if ((Get-LocalGroupMember -SID 'S-1-5-32-544').SID.Value -contains $player.sid) { throw 'the player is an administrator and could switch all of this off' }
  $source = Join-Path (Split-Path $PSCommandPath) 'NimbuzSeat.cs'
  [void][IO.Directory]::CreateDirectory($SeatDir); [void][IO.Directory]::CreateDirectory((Split-Path $SeatNow)); [void][IO.Directory]::CreateDirectory($StateDir)
  & icacls.exe (Split-Path $SeatNow) /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' /grant '*S-1-5-32-544:(OI)(CI)F' /grant "*$($player.sid):(OI)(CI)RX" /Q | Out-Null
  $new = "$SeatExe.new"
  $said = & "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$new" $source
  if ($LASTEXITCODE -or -not (Test-Path -LiteralPath $new)) { throw "NimbuzSeat.cs: $($said | Select-Object -First 3)" }
  if (Test-Path -LiteralPath $SeatExe) { Remove-Item -LiteralPath "$SeatExe.old" -Force -ErrorAction SilentlyContinue; Move-Item -LiteralPath $SeatExe -Destination "$SeatExe.old" -Force }  # a running one can be renamed, not replaced
  Move-Item -LiteralPath $new -Destination $SeatExe -Force
  # Valve's developer kit, once the owner has accepted its licence and put the file here
  $kit = Join-Path (Split-Path $PSCommandPath) 'steam_api64.dll'; Remove-Item -LiteralPath $SteamOwned -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $kit) {
    $sign = Get-AuthenticodeSignature -LiteralPath $kit
    if ($sign.Status -ne 'Valid' -or $sign.SignerCertificate.Subject -notmatch 'O="?Valve Corp') { throw "steam_api64.dll isn't Valve's" }
    Copy-Item -LiteralPath $kit -Destination (Join-Path $SeatDir 'steam_api64.dll') -Force
    $said = & "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ "/out:$SteamOwned" (Join-Path (Split-Path $PSCommandPath) 'SteamOwned.cs')
    if ($LASTEXITCODE) { throw "SteamOwned.cs: $($said | Select-Object -First 3)" }
  }
  Set-Screen 'Ready when you are.'

  # what was there before, once, so that SeatOff can put it back
  $hive = "Registry::HKEY_USERS\$($player.sid)"; $keep = Join-Path $StateDir 'seat-before.json'; $was = @()
  $uac = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
  foreach ($v in Get-SeatPolicies) {
    $key = "$hive\$($v[0])"
    $was += [ordered]@{ key = $key; name = $v[1]; value = $(if (Test-Path -LiteralPath $key) { Get-Prop (Get-ItemProperty -LiteralPath $key) $v[1] } else { $null }); type = $v[3] }
  }
  $was += [ordered]@{ key = $uac; name = 'ConsentPromptBehaviorUser'; value = Get-Prop (Get-ItemProperty $uac) 'ConsentPromptBehaviorUser'; type = 'DWord' }
  if (-not (Test-Path -LiteralPath $keep)) { [IO.File]::WriteAllText($keep, (Write-Json ([ordered]@{ player = $player.sid; values = $was }))) }

  foreach ($v in Get-SeatPolicies) {
    $key = "$hive\$($v[0])"; if (-not (Test-Path -LiteralPath $key)) { [void](New-Item -Path $key -Force) }
    [void](New-ItemProperty -LiteralPath $key -Name $v[1] -Value $v[2] -PropertyType $v[3] -Force)
  }
  Set-ItemProperty $uac -Name ConsentPromptBehaviorUser -Value 0 -Type DWord  # no "enter an administrator's password"
  # it needs PowerShell as the player; the seat does the same by itself
  Get-ScheduledTask -TaskName 'Nimbuz - Primary Display' -ErrorAction SilentlyContinue | Disable-ScheduledTask | Out-Null

  # Windows' firewall has to be on for real: a policy can keep it off while its own page says "on". The stream's ports first
  Get-NetFirewallRule -Group 'Nimbuz stream' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  [void](New-NetFirewallRule -DisplayName 'Nimbuz stream (signaling)' -Group 'Nimbuz stream' -Direction Inbound -Action Allow -Profile Any -Protocol TCP -LocalPort 8443)
  [void](New-NetFirewallRule -DisplayName 'Nimbuz stream (picture and sound)' -Group 'Nimbuz stream' -Direction Inbound -Action Allow -Profile Any -Protocol UDP -LocalPort '47998-48020')
  foreach ($p in 'DomainProfile', 'StandardProfile', 'PublicProfile') { if ((Get-Reg "$FirewallPolicy\$p" 'EnableFirewall') -eq '0') { Set-ItemProperty -LiteralPath "$FirewallPolicy\$p" -Name EnableFirewall -Value 1 -Type DWord } }
  Set-NetFirewallProfile -All -Enabled True
  & "$env:SystemRoot\System32\gpupdate.exe" /target:computer /force /wait:20 | Out-Null
  if (@(Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { [string]$_.Enabled -ne 'True' }).Count) { throw 'the firewall stays off' }

  # the player's programs reach the internet, never our own machines. The stream runs as SYSTEM and isn't touched
  Get-NetFirewallRule -Group 'Nimbuz seat' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  [void](New-NetFirewallRule -DisplayName 'Nimbuz seat: no private networks for players' -Group 'Nimbuz seat' -Direction Outbound -Action Block -Profile Any -LocalUser "D:(A;;CC;;;$($player.sid))" -RemoteAddress $PrivateNets)
  if (-not (Set-GameRules '')) { throw 'the program rules are not in force' }
  return [ordered]@{ on = $true; player = $player.name; program = (Get-FileHash -LiteralPath $SeatExe -Algorithm SHA256).Hash.Substring(0, 16); note = 'holds from the next sign-in' }
}

function Uninstall-Seat {
  $keep = Join-Path $StateDir 'seat-before.json'
  if (Test-Path -LiteralPath $keep) {
    foreach ($v in @((Read-Text $keep | ConvertFrom-Json).values)) {
      if (-not (Test-Path -LiteralPath $v.key)) { continue }
      if ($null -eq $v.value) { Remove-ItemProperty -LiteralPath $v.key -Name $v.name -Force -ErrorAction SilentlyContinue } else { Set-ItemProperty -LiteralPath $v.key -Name $v.name -Value $v.value -Type $v.type }
    }
    Remove-Item -LiteralPath $keep -Force
  }
  Get-NetFirewallRule -Group 'Nimbuz seat' -ErrorAction SilentlyContinue | Remove-NetFirewallRule  # the firewall itself stays on
  Get-ScheduledTask -TaskName 'Nimbuz - Primary Display' -ErrorAction SilentlyContinue | Enable-ScheduledTask | Out-Null
  $rules = Set-GameRules ''
  return [ordered]@{ on = $false; rules = $rules; note = 'the desktop is back from the next sign-in' }
}

# ── The session is over ──────────────────────────────────────────────────────────────────────────────────────────────

# How the start went and how the game ended, in Steam's own words, before its log goes. Only its steps for this one game: nothing
# about the account. "Slow" and "it closed by itself" can then be told from "the player quit"
function Save-Trace($State) {
  if ($State.launcher -ne 'steam' -or [string]$State.productId -notmatch '^\d+$') { return }
  $id = [string]$State.productId
  $steps = @([regex]::Matches((Read-SteamLog $State), "(?m)^\[\S+ (\S+)\] GameAction \[AppID $id, ActionID \d+\] : LaunchApp ([^\r\n`"]*)") | ForEach-Object { "$($_.Groups[1].Value) $($_.Groups[2].Value.Trim() -replace '^changed task to ', '' -replace ' with$', '')" })
  $log = "${env:ProgramFiles(x86)}\Steam\logs\gameprocess_log.txt"; $ends = @()
  if (Test-Path -LiteralPath $log) {
    $since = [DateTime]::Parse([string]$State.openedAt, $null, [Globalization.DateTimeStyles]::RoundtripKind).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss')
    $ends = @(Get-Content -LiteralPath $log -Tail 400 | Where-Object { $_ -match "^\[([^\]]+)\] AppID $id no longer tracking PID \d+, exit code (-?\d+)" -and [string]::CompareOrdinal($Matches[1], $since) -ge 0 } | ForEach-Object { $m = [regex]::Match($_, '^\[\S+ (\S+)\].*exit code (-?\d+)'); "$($m.Groups[1].Value) code $($m.Groups[2].Value)" })
  }
  if ($steps.Count -or $ends.Count) { Write-Note "start of $(Split-Path $State.folder -Leaf): $(($steps | Select-Object -Last 40) -join ', '); ended: $(if ($ends.Count) { $ends -join ', ' } else { 'by the session' })" }
}

function Invoke-Close($O) {
  $s = Read-State
  $done = [ordered]@{ id = [string]$O.id; attempt = 1; cleaned = $true }
  if (-not $s -or $s.id -ne $O.id) { return $done }
  $done.attempt = [int]$s.attempt
  Add-Said $done $s
  if ((Get-Prop $s 'error') -or (Get-Prop $s 'cleaned')) { return $done }

  $before = @($s.before | Where-Object { $null -ne $_ } | ForEach-Object { [int]$_ })
  $ours = { @(Select-Game (Get-Programs) $s.folder | Where-Object { $before -notcontains [int]$_.ProcessId }) }
  $game = @(& $ours)
  $player = Get-Player
  if ($game.Count -and $player) {
    # the way a window's X does it, so the game can save; whoever is still there after ten seconds is ended
    Start-AsPlayer $player "$env:SystemRoot\System32\taskkill.exe" (($game | ForEach-Object { "/PID $($_.ProcessId)" }) -join ' ')
    for ($i = 0; $i -lt 10 -and @(& $ours).Count; $i++) { Start-Sleep -Seconds 1 }
  }
  & $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

  if (-not $s.launcherWasUp) {
    $opened = [DateTime]::Parse([string]$s.openedAt, $null, [Globalization.DateTimeStyles]::RoundtripKind)
    # a moment for the launcher to upload the save
    if ($game.Count) { Start-Sleep -Seconds 10 }
    Get-Programs | Where-Object { $LauncherPrograms[[string]$s.launcher] -contains $_.Name -and $_.CreationDate.ToUniversalTime() -ge $opened.AddSeconds(-5) } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  }
  try { Save-Trace $s } catch { Write-Note "trace: $($_.Exception.Message)" }
  Unregister-ScheduledTask -TaskName $OpenTask -Confirm:$false -ErrorAction SilentlyContinue
  Set-Screen 'Session over. Signing out.'
  # also what the player tried in the last moment before it ended
  try { [void]@(Read-Refused $s $player) } catch { }; Add-Attempts $done $s (Get-Programs) -Full
  $end = [ordered]@{ id = [string]$s.id; attempt = [int]$s.attempt; cleaned = $true }; Add-Said $end ([pscustomobject]$done)
  Write-State $end
  return $done
}

# ── Nobody's account stays here ──────────────────────────────────────────────────────────────────────────────────────

# Where launchers keep a sign-in. "save" holds saved games too: it is put aside for administrators, never deleted.
# What is found is only ever named by its place here; nothing in it is read out or logged.
$SignInPlaces = @(
  @('steam', 'path', '{steam}\config\loginusers.vdf'), @('steam', 'path', '{steam}\ssfn*'), @('steam', 'vdf', '{steam}\config\config.vdf', 'ConnectCache'),
  @('steam', 'path', '{local}\Steam\local.vdf'), @('steam', 'path', '{local}\Steam\htmlcache'), @('steam', 'save', '{steam}\userdata\*'),
  @('steam', 'reg', '{user}\Software\Valve\Steam', 'AutoLoginUser'), @('steam', 'reg', '{user}\Software\Valve\Steam\ActiveProcess', 'ActiveUser'),
  @('epic', 'ini', '{local}\EpicGamesLauncher\Saved\Config\Windows*\GameUserSettings.ini', 'RememberMe'), @('epic', 'ini', '{local}\EpicGamesLauncher\Saved\Config\Windows*\GameUserSettings.ini', 'Offline'),
  @('epic', 'path', '{local}\EpicGamesLauncher\Saved\webcache*'),
  @('ubisoft', 'path', '{local}\Ubisoft Game Launcher\ConnectSecureStorage.dat'), @('ubisoft', 'path', '{local}\Ubisoft Game Launcher\user.vdat'),
  @('ubisoft', 'path', '{local}\Ubisoft Game Launcher\cache\ownership'), @('ubisoft', 'path', '{local}\Ubisoft Game Launcher\cache\activations'), @('ubisoft', 'path', '{local}\Ubisoft Game Launcher\cache\http2'),
  @('ea', 'path', '{local}\Electronic Arts\EA Desktop'), @('ea', 'path', '{data}\Electronic Arts\EA Services\License\*'),
  @('rockstar', 'path', '{local}\Rockstar Games\Launcher\settings_user.dat'), @('rockstar', 'path', '{local}\Rockstar Games\Social Club'),
  @('rockstar', 'path', '{documents}\Rockstar Games\Social Club'), @('rockstar', 'save', '{documents}\Rockstar Games\*\Profiles'),
  # launchers send people to the browser to sign in with Google, Apple, Xbox…
  @('browser', 'path', '{local}\Microsoft\Edge\User Data\*\Network\Cookies*'), @('browser', 'path', '{local}\Microsoft\Edge\User Data\*\Login Data*')
)
$SignInPrograms = '^(steam|steamwebhelper|EpicGamesLauncher|EpicWebHelper|EpicGamesUpdater|EpicOnlineServices.*|EOSOverlayRenderer.*|upc|UbisoftConnect|UbisoftGameLauncher|UplayWebCore|UbisoftExtension|EADesktop|EALauncher|EABackgroundService|EACefSubProcess|EALocalHostSvc|RockstarService|SocialClubHelper|msedge)\.exe$'

function Get-SignInRoots($Player) {
  $home_ = Get-Reg "Registry::HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$($Player.sid)" 'ProfileImagePath'
  if (-not $home_ -or -not (Test-Path -LiteralPath $home_)) { throw 'no profile' }
  $steam = @("${env:ProgramFiles(x86)}\Steam", "$env:ProgramFiles\Steam") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  @{ steam = $steam; local = "$home_\AppData\Local"; documents = "$home_\Documents"; data = $env:ProgramData; user = "Registry::HKEY_USERS\$($Player.sid)" }
}

# With -Clear it is taken away; without, it is only looked for. Returns the places that hold something.
function Get-SignIns($Roots, [switch]$Clear, [string]$Aside) {
  $found = New-Object Collections.Generic.List[string]; $n = 0
  foreach ($place in $SignInPlaces) {
    $n++; $kind = $place[1]; $path = $place[2]; $name = if ($place.Count -gt 3) { $place[3] } else { '' }
    $root = [regex]::Match($path, '^\{(\w+)\}').Groups[1].Value
    if (-not $Roots[$root]) { continue }
    $path = $Roots[$root] + $path.Substring($root.Length + 2)
    $label = "$($place[0]): $($place[2])$(if ($name) { " [$name]" })"
    try {
      if ($kind -eq 'reg') {
        $value = Get-Reg $path $name
        if (-not $value -or $value -eq '0') { continue }
        if ($Clear) { Remove-ItemProperty -LiteralPath $path -Name $name -Force -ErrorAction Stop } else { $found.Add($label) }
        continue
      }
      foreach ($item in @(Get-Item -Path $path -Force -ErrorAction SilentlyContinue)) {
        if ($kind -eq 'path' -or $kind -eq 'save') {
          if (-not $Clear) { $found.Add($label); break }
          if ($kind -eq 'path') { Remove-Item -LiteralPath $item.FullName -Recurse -Force -ErrorAction Stop; continue }
          [void][IO.Directory]::CreateDirectory($Aside)
          Move-Item -LiteralPath $item.FullName -Destination (Join-Path $Aside "$n-$($item.Parent.Name)-$($item.Name)") -Force -ErrorAction Stop
          continue
        }
        $reader = New-Object IO.StreamReader ($item.FullName, $true); try { $text = $reader.ReadToEnd(); $encoding = $reader.CurrentEncoding } finally { $reader.Dispose() }
        $part = if ($kind -eq 'ini') { "(?ims)^\[$name\][ \t]*\r?\n(.*?)(?=^\[|\z)" } else { "(?i)`"$name`"\s*\{([^{}]*)\}" }
        $holds = if ($kind -eq 'ini') { '(?m)^\s*[^;=\s][^=\r\n]*=[ \t]*\S' } else { '\S' }
        if (-not @([regex]::Matches($text, $part) | Where-Object { $_.Groups[1].Value -match $holds }).Count) { continue }
        if ($Clear) { [IO.File]::WriteAllText($item.FullName, [regex]::Replace($text, $part, ''), $encoding) } else { $found.Add($label) }
      }
    } catch { if (-not $Clear) { $found.Add("$label (can't be read)") } }  # what can't be looked at isn't clean
  }
  return $found.ToArray()  # callers wrap it in @( )
}

# The session is over: everything is closed and signed out, and looked at once more. Only "clean" lets the next player in.
function Invoke-Clean($O) {
  $answer = [ordered]@{ id = [string]$O.id; clean = $false; left = @() }
  if ($answer.id -notmatch '^[A-Za-z0-9_-]{1,64}$') { return $answer }
  $player = Get-Player
  if (-not $player) { $answer.left = @('no desktop'); return $answer }
  $roots = Get-SignInRoots $player
  $programs = { @(Get-CimInstance Win32_Process | Where-Object { $_.Name -match $SignInPrograms -or ($_.Name -eq 'Launcher.exe' -and $_.ExecutablePath -match '\\Rockstar Games\\') -or ($_.SessionId -ne 0 -and $_.ExecutablePath -match '\\(Electronic Arts\\EA Desktop|Ubisoft\\Ubisoft Game Launcher|Epic Games\\Launcher)\\') }) }
  # they write their sign-in back when they close, so all of them have to be gone first
  for ($i = 0; $i -lt 5 -and @(& $programs).Count; $i++) { [void](Stop-Programs @(& $programs | ForEach-Object { [int]$_.ProcessId })); Start-Sleep -Milliseconds 500 }
  if (@(& $programs).Count) { $answer.left = @('a launcher is still open'); return $answer }
  $aside = Join-Path $StateDir "saves\$($answer.id)"
  [void](Get-SignIns $roots -Clear -Aside $aside)
  if (Test-Path -LiteralPath $aside) {
    & icacls.exe (Join-Path $StateDir 'saves') /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' /grant '*S-1-5-32-544:(OI)(CI)F' /Q | Out-Null
    & icacls.exe "$aside\*" /reset /T /C /Q | Out-Null
  }
  # Steam's log may hold what the last player owns
  Get-ChildItem -Path "$($roots.steam)\logs" -Filter 'console_log*.txt' -File -ErrorAction SilentlyContinue | Where-Object { (Select-String -LiteralPath $_.FullName -Pattern 'License packageID' -Quiet) } | Remove-Item -Force -ErrorAction SilentlyContinue
  Get-ChildItem -Path "$($roots.local)\Nimbuz" -Filter 'owned-*.txt' -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  $answer.left = @(Get-SignIns $roots)
  Get-Service EABackgroundService -ErrorAction SilentlyContinue | Where-Object { $_.Status -ne 'Running' } | Start-Service -ErrorAction SilentlyContinue  # closed above; the EA app can't start it for a player
  if (-not (Set-GameRules '')) { $answer.left += 'other games are not blocked' }
  if (Test-SeatOn $player) {
    Repair-Seat $player
    foreach ($fault in @(Get-SeatFaults $player (Get-Programs))) { $answer.left += "seat: $fault" }
  }
  $answer.clean = -not $answer.left.Count
  Set-Screen $(if ($answer.clean) { 'Ready when you are.' } else { 'This machine is being checked.' })
  return $answer
}

# ── Ready before anyone asks ─────────────────────────────────────────────────────────────────────────────────────────

# What counts as somebody's sign-in when a machine is handed to the next player. Caches a launcher makes by itself don't
function Get-LeftBehind($Player) { @(Get-SignIns (Get-SignInRoots $Player) | Where-Object { $_ -notmatch 'htmlcache|webcache|http2|Cookies' }) }
# Closes the launchers and takes away what is left of a sign-in. Only for a machine that is nobody's at this moment
function Clear-LeftBehind($Player, [string]$Aside) {
  [void](Stop-Programs @(Get-CimInstance Win32_Process -Property ProcessId, Name, SessionId | Where-Object { $_.Name -match $SignInPrograms -and $_.SessionId -ne 0 } | ForEach-Object { [int]$_.ProcessId }))
  Start-Sleep -Milliseconds 300
  [void](Get-SignIns (Get-SignInRoots $Player) -Clear -Aside (Join-Path $StateDir "saves\$Aside"))
}

# On a free machine Steam and Epic are opened and wait at their empty sign-in: a player has them at once, and a store that doesn't get
# there is noticed before anybody is given this machine. Never while a session is on, or with an account here. Steam is opened anew
# after a while (minutes). Epic's page is loaded for the player who comes (Invoke-Open), and here only so that the launcher stays up to
# date: 58 machines that load it every 25 minutes with nobody in front of them look like a robot to Epic
$RenewMinutes = @{ steam = 25; epic = 360 }
function Invoke-Warm {
  $answer = [ordered]@{ warm = $false; why = ''; stores = [ordered]@{} }
  $s = Read-State
  if ($s -and -not (Get-Prop $s 'cleaned') -and -not (Get-Prop $s 'error')) { $answer.why = 'a session is on'; return $answer }
  $player = Get-Player
  if (-not $player -or -not (Test-SeatOn $player)) { $answer.why = 'no locked seat'; return $answer }
  if (@(Get-SeatFaults $player (Get-Programs)).Count) { Repair-Seat $player; if (@(Get-SeatFaults $player (Get-Programs)).Count) { [void](Set-GameRules '') } }
  $programs = Get-Programs
  $faults = @(Get-SeatFaults $player $programs)
  if ($faults.Count) { $answer.why = "the seat is not in order: $($faults -join ', ')"; return $answer }
  $ids = @('steam', 'epic' | Where-Object { Get-LinkHandler $_ }); $failed = @()
  $left = @(Get-LeftBehind $player)
  if ($left.Count) {
    Write-Note "left on the free machine, cleaned: $($left -join '; ')"; Clear-LeftBehind $player 'warm'; $programs = Get-Programs
    if (@(Get-LeftBehind $player).Count) { $answer.why = 'an account is here'; return $answer }
  }
  # every machine at a time of its own, or all of them would do it in the same minute
  $own = 0.8 + 0.4 * ([Math]::Abs([int64]$Vm.GetHashCode()) % 100) / 100
  $due = @($ids | Where-Object { -not (Test-AtSignIn $_ $player $programs) -or ((Get-Date) - (Get-StoreMain $_ $programs).CreationDate).TotalMinutes -ge $RenewMinutes[$_] * $own })
  if ($due.Count) {
    foreach ($id in $due) { [void](Close-Store $id $player) }
    try { [void](Invoke-SetupAll (Get-Library -Quick) $player) } catch { Write-Note "Steam's setup: $($_.Exception.Message)" }
    $failed = @(Open-Stores $due $player)
    $answer.why = $(if ($failed.Count) { "$($failed -join ' and ') did not get to the sign-in" } else { 'opened' })
  }
  foreach ($id in $ids) { $answer.stores[$id] = $failed -notcontains $id }
  $answer.warm = -not $failed.Count
  return $answer
}

# ── By itself, where the machine can reach the API ───────────────────────────────────────────────────────────────────

function Send-Signed($Settings, [string]$Path, $Body) {
  $bytes = [Text.Encoding]::UTF8.GetBytes((Write-Json $Body))
  $hmac = New-Object Security.Cryptography.HMACSHA256 (, [Text.Encoding]::UTF8.GetBytes($Settings.secret))
  $sign = -join ($hmac.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
  Invoke-RestMethod -Method Post -Uri "$($Settings.api.TrimEnd('/'))/v1/infra/$Path" -Body $bytes -ContentType 'application/json; charset=utf-8' -Headers @{ 'X-Nimbus-Signature' = "sha256=$sign" } -TimeoutSec 20
}

# ── Getting a freshly started PC ready ───────────────────────────────────────────────────────────────────────────────

# A player's PC starts as new every time: the same Windows, the same games, and nothing of anyone before. What differs is set
# here: the address the picture comes from, and the launchers' own records of what is on the library. Those are made from the
# files the launchers left next to each game, so they fit whatever is installed today. Nothing on the library is changed.
function Read-EpicManifest([string]$File) {
  $stream = [IO.File]::Open($File, 'Open', 'Read', 'Read')
  try {
    $r = New-Object IO.BinaryReader $stream
    if ($stream.Length -lt 60 -or $r.ReadUInt32() -ne 0x44BEC00C) {
      $text = Read-Text $File; $get = { param($name) [regex]::Match($text, '"' + $name + '"\s*:\s*"([^"]*)"').Groups[1].Value }
      return [pscustomobject]@{ id = [IO.Path]::GetFileNameWithoutExtension($File); app = (& $get 'AppNameString'); version = (& $get 'BuildVersionString'); exe = (& $get 'LaunchExeString'); arguments = (& $get 'LaunchCommand') }
    }
    $head = $r.ReadUInt32(); [void]$r.ReadUInt32(); [void]$r.ReadUInt32(); [void]$r.ReadBytes(20); $packed = $r.ReadByte() -band 1
    $stream.Position = $head
    if ($packed) { [void]$r.ReadBytes(2); $stream.Position = $head + 2; $r = New-Object IO.BinaryReader (New-Object IO.Compression.DeflateStream($stream, [IO.Compression.CompressionMode]::Decompress)) }
    $word = { $n = $r.ReadInt32(); if ($n -eq 0) { '' } elseif ($n -lt 0) { [Text.Encoding]::Unicode.GetString($r.ReadBytes(-2 * $n)).TrimEnd([char]0) } else { [Text.Encoding]::UTF8.GetString($r.ReadBytes($n)).TrimEnd([char]0) } }
    [void]$r.ReadUInt32(); [void]$r.ReadByte(); [void]$r.ReadUInt32(); [void]$r.ReadByte(); [void]$r.ReadUInt32()
    $app = & $word; $version = & $word; $exe = & $word; $arguments = & $word
    return [pscustomobject]@{ id = [IO.Path]::GetFileNameWithoutExtension($File); app = $app; version = $version; exe = $exe; arguments = $arguments }
  } finally { $stream.Dispose() }
}
# $Games: what our database knows of each Epic game (its three ids at the store); the rest comes from the library itself
function Set-EpicRecords($Library, $Games) {
  $items = Join-Path $env:ProgramData 'Epic\EpicGamesLauncher\Data\Manifests'; $installs = Join-Path $env:ProgramData 'Epic\EpicOnlineServicesShared\InstallHelper\InstalledItems'
  $oldItem = @{}; $oldInstall = @{}; $copy = { param($x) ConvertTo-Json $x -Depth 9 | ConvertFrom-Json }; $problems = @(); $new = @(); $n = 0
  foreach ($f in @(Get-ChildItem -LiteralPath $items -Filter '*.item' -File -ErrorAction SilentlyContinue)) { $j = Read-Text $f.FullName | ConvertFrom-Json; $oldItem[[string]$j.AppName] = $j }
  foreach ($f in @(Get-ChildItem -LiteralPath $installs -Filter '*.egi' -File -ErrorAction SilentlyContinue | Where-Object { $_.Length })) { $j = Read-Text $f.FullName | ConvertFrom-Json; if (Get-Prop $j 'v4') { $oldInstall[[string]$j.v4.artifactId] = $j } }
  if (-not $oldItem.Count -or -not $oldInstall.Count) { return [pscustomobject]@{ games = 0; changed = $false; problems = @('Epic has no record to go by') } }
  $anyItem = @($oldItem.Values)[0]; $anyInstall = @($oldInstall.Values)[0]
  foreach ($g in $Games) {
    $n++; $dir = Join-Path $Library.root $g.path; $store = "$dir\.egstore"
    $all = @(Get-ChildItem -LiteralPath $store -Filter '*.manifest' -File -Force -ErrorAction SilentlyContinue | ForEach-Object { Read-EpicManifest $_.FullName })
    $fit = @($all | Where-Object { $_.version -ceq $g.version })
    if ($fit.Count -ne 1) { $byApp = @($all | Where-Object { $_.app -eq $g.appName }); if ($byApp.Count) { $fit = $byApp } elseif ($all.Count -eq 1) { $fit = $all } }
    if ($fit.Count -ne 1) { $problems += "Epic: $($g.path): $($all.Count) descriptions, none that fits"; continue }
    $m = $fit[0]; $known = $oldItem.ContainsKey($g.appName); $item = & $copy $(if ($known) { $oldItem[$g.appName] } else { $anyItem })
    $install = & $copy $(if ($oldInstall.ContainsKey($g.appName)) { $oldInstall[$g.appName] } else { $anyInstall })
    $revision = $(if ($oldInstall.ContainsKey($g.appName)) { [string]$install.v4.revision } else { '08DF02CA1DE6D391' + ('{0:X16}' -f (4096 + $n)) })
    $set = @{ InstallationGuid = $m.id; InstallLocation = $dir; ManifestLocation = $store; CompleteManifestPath = "$store\$($m.id).manifest"; PendingManifestPath = "$store\Pending\$($m.id).manifest"; StagingLocation = "$store/bps"
      CompleteVersion = $m.version; AppVersionString = $m.version; LaunchExecutable = $m.exe; LaunchCommand = $m.arguments; MandatoryAppFolderName = (Split-Path $dir -Leaf); CatalogNamespace = $g.namespace; CatalogItemId = $g.productId; AppName = $g.appName
      bIsIncompleteInstall = $false; bNeedsValidation = $false; InstallSize = [int64]$g.sizeBytes; EoshRevision = $revision }
    if (-not $known) { $set.DisplayName = $g.title; $set.InstallSessionId = [guid]::NewGuid().ToString('N').ToUpperInvariant() }
    foreach ($name in $set.Keys) { if ($item.PSObject.Properties[$name]) { $item.$name = $set[$name] } }
    $v = $install.v4; $v.installationId = $m.id; $v.state = 'Installed'; $v.revision = $revision; $v.dir = $dir; $v.metaDir = $store; $v.manifestPath = $set.CompleteManifestPath; $v.pendingManifestPath = $set.PendingManifestPath
    $v.sandboxId = $g.namespace; $v.itemId = $g.productId; $v.artifactId = $g.appName; $v.manifestUris = @()
    $v.manifestData.version = $m.version; $v.manifestData.launchExe = $m.exe; $v.manifestData.launchCommand = $m.arguments; $v.manifestData.buildSize = [int64]$g.sizeBytes
    $new += [pscustomobject]@{ id = $m.id; item = $item; install = $install }
  }
  $want = (@($new | ForEach-Object { $_.id }) | Sort-Object) -join ' '
  $have = { param($where, $type) (@(Get-ChildItem -LiteralPath $where -Filter "*.$type" -File -ErrorAction SilentlyContinue | ForEach-Object { $_.BaseName }) | Sort-Object) -join ' ' }
  if (-not $new.Count -or ((& $have $items 'item') -eq $want -and (& $have $installs 'egi') -eq $want)) { return [pscustomobject]@{ games = $new.Count; changed = $false; problems = $problems } }
  # it reads them when it starts and writes them when it ends, so it has to be closed
  [void](Stop-Programs @(Get-Process EpicGamesLauncher, EpicWebHelper, EpicOnlineServices*, EOSOverlayRenderer* -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.Id }))
  Stop-Service EpicOnlineServices, EpicGamesUpdater -Force -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1
  Get-ChildItem -LiteralPath $items -Filter '*.item' -File | Remove-Item -Force; Get-ChildItem -Path "$items\Pending\*.item" -File -ErrorAction SilentlyContinue | Remove-Item -Force; Get-ChildItem -LiteralPath $installs -Filter '*.egi' -File | Remove-Item -Force
  $plain = New-Object Text.UTF8Encoding($false)
  foreach ($x in $new) { [IO.File]::WriteAllText("$items\$($x.id).item", (ConvertTo-Json $x.item -Depth 9), $plain); [IO.File]::WriteAllText("$installs\$($x.id).egi", (ConvertTo-Json $x.install -Depth 9 -Compress), $plain) }
  return [pscustomobject]@{ games = $new.Count; changed = $true; problems = $problems }
}
function Set-RegText([string]$Key, [string]$Name, [string]$Value) {
  if ((Get-Reg $Key $Name) -ceq $Value) { return }
  if (-not (Test-Path -LiteralPath $Key)) { [void](New-Item -Path $Key -Force) }
  [void](New-ItemProperty -LiteralPath $Key -Name $Name -Value $Value -PropertyType String -Force)
}
# The PC's own ceiling: a smaller PC doesn't offer the games a size or rate above it, so nobody can pick one inside a game either
function Set-DisplayLimit([int]$Width, [int]$Height, [int]$Fps) {
  $file = 'C:\ProgramData\Nimbuz\Display\vdd_settings.xml'
  if (-not (Test-Path -LiteralPath $file)) { throw 'the display has no settings' }
  $xml = New-Object Xml.XmlDocument; $xml.PreserveWhitespace = $true; $xml.Load($file); $gone = 0
  foreach ($r in @($xml.SelectNodes('//resolutions/resolution'))) {
    # the same room as in the picture program: 1920x1200 counts as 1080p
    if ([int64]$r.width * [int64]$r.height * 8 -le [int64]$Width * $Height * 9 -and [int]$r.refresh_rate -le $Fps) { continue }
    [void]$r.ParentNode.RemoveChild($r); $gone++
  }
  if (-not $gone) { return $false }
  if (-not $xml.SelectNodes('//resolutions/resolution').Count) { throw 'no display size would be left' }
  $xml.Save($file)
  $display = Get-PnpDevice -Class Display -Status OK -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -eq 'Virtual Display Driver' } | Select-Object -First 1
  if (-not $display) { throw 'the display is not there' }
  & "$env:SystemRoot\System32\pnputil.exe" /restart-device $display.InstanceId | Out-Null
  for ($i = 0; $i -lt 20 -and (Get-PnpDevice -InstanceId $display.InstanceId -ErrorAction SilentlyContinue).Status -ne 'OK'; $i++) { Start-Sleep -Milliseconds 500 }
  Start-Sleep -Seconds 2
  return $true
}
# Settings of the picture program. Only SYSTEM and administrators can read this file
function Set-StreamSettings($Values) {
  $file = 'C:\ProgramData\Nimbuz\Config\session.env'; $before = $(if (Test-Path -LiteralPath $file) { Read-Text $file } else { '' })
  $lines = @($before -split "`r?`n" | Where-Object { $line = $_; $line.Trim() -and -not @($Values.Keys | Where-Object { $line -match "^\s*$_\s*=" }).Count }) + @($Values.Keys | Sort-Object | ForEach-Object { "$_=$($Values[$_])" })
  $after = ($lines -join "`r`n") + "`r`n"
  if ($after -ceq $before) { return $false }
  [IO.File]::WriteAllText($file, $after, (New-Object Text.UTF8Encoding($false))); return $true
}
# A newer black screen than the one in the shared Windows: made on this PC and put in its place. Only between players
function Update-Seat($Player) {
  $source = Join-Path (Split-Path $PSCommandPath) 'NimbuzSeat.cs'; $mark = Join-Path $SeatDir 'source.txt'
  if (-not $Player -or -not (Test-SeatOn $Player) -or -not (Test-Path -LiteralPath $SeatExe) -or -not (Test-Path -LiteralPath $source)) { return }
  $want = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash
  if ((Test-Path -LiteralPath $mark) -and (Read-Text $mark).Trim() -eq $want) { return }
  $new = "$SeatExe.new"
  $said = & "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$new" $source
  if ($LASTEXITCODE -or -not (Test-Path -LiteralPath $new)) { throw "NimbuzSeat.cs: $($said | Select-Object -First 3)" }
  Remove-Item -LiteralPath "$SeatExe.old" -Force -ErrorAction SilentlyContinue; Move-Item -LiteralPath $SeatExe -Destination "$SeatExe.old" -Force
  Move-Item -LiteralPath $new -Destination $SeatExe -Force
  Get-Process -Name NimbuzSeat -ErrorAction SilentlyContinue | Stop-Process -Force
  Start-AsPlayer $Player $SeatExe $null
  for ($i = 0; $i -lt 20 -and -not (Get-Process -Name NimbuzSeat -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
  if (-not (Get-Process -Name NimbuzSeat -ErrorAction SilentlyContinue)) {
    # never without one: the old one takes over again, and the PC can be used as before
    Move-Item -LiteralPath $SeatExe -Destination "$SeatExe.bad" -Force; Move-Item -LiteralPath "$SeatExe.old" -Destination $SeatExe -Force; Start-AsPlayer $Player $SeatExe $null
    throw 'the new black screen did not start, the old one is back'
  }
  [IO.File]::WriteAllText($mark, $want); Write-Note 'the black screen was renewed'
}
# A page, and above all a check for robots, that is loaded with a wrong time can count as run out at once. Windows corrects its clock
# two minutes after a start; so it is looked at here, before any store opens. $Now: the backend's time, in milliseconds since 1970
function Set-Clock($Now) {
  $right = $Now -as [int64]; if (-not $right) { return }
  $off = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $right
  if ($off -gt -3000 -and $off -lt 15000) { return }  # that time was on its way for a moment, so a little later is right
  [void](Set-Date -Date ([DateTimeOffset]::FromUnixTimeMilliseconds($right + 500).LocalDateTime)); & "$env:SystemRoot\System32\w32tm.exe" /resync /nowait | Out-Null
  Write-Note "the clock was $([Math]::Round($off / 1000)) s off and was set right"
}
function Invoke-Ready($O) {
  $answer = [ordered]@{ ready = $false; address = $false; epic = 0; ubisoft = 0; ea = 0; problems = @() }
  $s = Read-State
  if ($s -and -not (Get-Prop $s 'cleaned') -and -not (Get-Prop $s 'error')) { $answer.ready = $true; $answer.problems = @('a session is on: nothing changed'); return $answer }
  try { Set-Clock (Get-Prop $O 'now') } catch { Write-Note "the clock: $($_.Exception.Message)" }
  $address = [string](Get-Prop $O 'publicIp'); $file = 'C:\ProgramData\Nimbuz\Config\public-ip.txt'
  if ($address -match '^\d{1,3}(\.\d{1,3}){3}$') {
    $new = $false
    if (-not (Test-Path -LiteralPath $file) -or (Read-Text $file).Trim() -ne $address) { [IO.File]::WriteAllText($file, $address); $new = $true }
    $settings = @{ NIMBUS_VM_ID = $Vm }; $picture = Get-Prop $O 'picture'; $secret = [string](Get-Prop $O 'passSecret')
    if ($secret -match '^[0-9a-f]{64}$') { $settings.STREAM_TICKET_SECRET = $secret } else { $answer.problems += 'no secret for the passes: anyone could connect' }
    if ($picture) {
      $settings.MAX_RESOLUTION = "$([int]$picture.width)x$([int]$picture.height)"; $settings.MAX_FPS = [string][int]$picture.fps
      try { if (Set-DisplayLimit $picture.width $picture.height $picture.fps) { $new = $true } } catch { $answer.problems += "display: $($_.Exception.Message)" }
    } else { $answer.problems += 'no limit for the picture was given' }
    if (Set-StreamSettings $settings) { $new = $true }
    if ($new) { Restart-Service NimbusStreamService -Force }
    for ($i = 0; $i -lt 40 -and -not $answer.address; $i++) { $answer.address = [bool]@(Get-NetTCPConnection -State Listen -LocalPort 8443 -ErrorAction SilentlyContinue).Count; if (-not $answer.address) { Start-Sleep -Milliseconds 500 } }
    if (-not $answer.address) { $answer.problems += 'the picture program does not answer' } else { try { Save-Stream } catch { Write-Note "the stream program's fingerprint: $($_.Exception.Message)" } }
  } else { $answer.problems += 'no address was given' }
  try { Update-Seat (Get-Player) } catch { $answer.problems += "seat: $($_.Exception.Message)" }
  $library = Get-Library
  try { $e = Set-EpicRecords $library @(Get-Prop $O 'epic' | Where-Object { $_ }); $answer.epic = $e.games; $answer.problems += @($e.problems) } catch { $answer.problems += "Epic: $($_.Exception.Message)" }
  foreach ($g in @(Get-Prop $O 'ubisoft' | Where-Object { $_ -and [string]$_.productId -match '^\d+$' })) {
    $dir = Join-Path $library.root $g.path
    if (-not (Test-Path -LiteralPath $dir)) { $answer.problems += "Ubisoft: $($g.path) isn't there"; continue }
    $key = "HKLM:\SOFTWARE\WOW6432Node\Ubisoft\Launcher\Installs\$($g.productId)"
    Set-RegText $key 'InstallDir' ($dir.Replace('\', '/') + '/'); if (-not (Get-Reg $key 'Language')) { Set-RegText $key 'Language' 'en-US' }; $answer.ubisoft++
  }
  # EA's own description of a game says under which key its folder has to be written down
  foreach ($d in @(Get-ChildItem -LiteralPath $library.root -Directory) + @(Get-ChildItem -LiteralPath (Join-Path $library.root 'EA') -Directory -ErrorAction SilentlyContinue)) {
    $about = Join-Path $d.FullName '__Installer\installerdata.xml'
    if (-not (Test-Path -LiteralPath $about -PathType Leaf)) { continue }
    $m = [regex]::Match((Read-Text $about), '\[HKEY_LOCAL_MACHINE\\SOFTWARE\\([^\]\r\n]+)\\([^\]\\\r\n]+)\]', 'IgnoreCase')
    if (-not $m.Success) { $answer.problems += "EA: $($d.Name) doesn't say where its folder is written down"; continue }
    foreach ($root in 'HKLM:\SOFTWARE\WOW6432Node', 'HKLM:\SOFTWARE') { Set-RegText "$root\$($m.Groups[1].Value -replace '^WOW6432Node\\', '')" $m.Groups[2].Value "$($d.FullName)\" }
    $answer.ea++
  }
  $answer.ready = $answer.address -and -not @($answer.problems).Count
  Write-Note "made ready: Epic $($answer.epic), Ubisoft $($answer.ubisoft), EA $($answer.ea)$(if (@($answer.problems).Count) { '; ' + (@($answer.problems) -join '; ') })"
  return $answer
}

function Invoke-Agent {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $settings = Read-Text $SettingsFile | ConvertFrom-Json
  $nextScan = Get-Date
  $facts = $null; $clean = $null; $ready = $false
  while ($true) {
    $wait = 3
    try {
      if (-not $ready) { $ready = (Invoke-Ready (Send-Signed $settings 'rigs/setup' ([ordered]@{ vm = $settings.vm }))).ready }
      if ((Get-Date) -ge $nextScan) { [void](Send-Signed $settings 'inventory' (Invoke-Scan)); $nextScan = (Get-Date).AddHours(1) }
      $say = [ordered]@{ vm = $settings.vm }; if ($clean) { $say.clean = $clean } elseif ($facts) { $say.launch = $facts }
      $r = Send-Signed $settings 'rigs/launch' $say
      $clean = $null
      $facts = if ($r.order -and $r.order.do -eq 'clean') { $clean = Invoke-Clean $r.order; if (-not $clean.clean) { $wait = 15 }; $null } elseif ($r.order) { if ($r.order.do -eq 'open') { Invoke-Open $r.order } elseif ($r.order.do -eq 'reload') { Invoke-Reload $r.order } else { Invoke-Close $r.order } } elseif ($r.watch) { $wait = 0; Wait-Change 2; Get-Facts } else { $null }
    } catch { $wait = 15 }
    if ($Once) { return }
    Start-Sleep -Seconds $wait
  }
}

function Install-Agent {
  if ($Api -notmatch '^https://' -or $Secret.Length -lt 32) { throw 'Install needs -Api https://… and -Secret (INVENTORY_SECRET of the API)' }
  [void][IO.Directory]::CreateDirectory($StateDir)
  # only SYSTEM and administrators can read the secret
  & icacls.exe $StateDir /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' /grant '*S-1-5-32-544:(OI)(CI)F' /Q | Out-Null
  [IO.File]::WriteAllText($SettingsFile, (Write-Json ([ordered]@{ api = $Api; secret = $Secret; vm = $Vm })), (New-Object Text.UTF8Encoding($false)))
  $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action Run -Serial $Serial"
  $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  [void](Register-ScheduledTask -TaskName $AgentTask -Action $act -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings $set -User 'SYSTEM' -RunLevel Highest -Force)
  Start-ScheduledTask -TaskName $AgentTask
}

function Uninstall-Agent {
  [void](Uninstall-Seat)
  Clear-GameRules
  foreach ($t in $AgentTask, $OpenTask) { Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $StateDir -Recurse -Force -ErrorAction SilentlyContinue
}

function Read-Order { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Order)) | ConvertFrom-Json }

# one at a time: two orders at once would both see "not open yet"
$lock = New-Object Threading.Mutex($false, 'Global\NimbuzLibrary')
$needsLock = $Action -in 'Open', 'State', 'Close', 'Clean', 'SeatOn', 'SeatOff', 'Warm', 'Ready', 'Reload'
if ($needsLock) { try { if (-not $lock.WaitOne(60000)) { throw 'busy' } } catch [Threading.AbandonedMutexException] { } }
try {
  switch ($Action) {
    'Scan' { Write-Json (Invoke-Scan) }
    'Open' { Write-Json (Invoke-Open (Read-Order)) }
    'State' { if ($Wait -gt 0) { Wait-Change ([Math]::Min($Wait, 10)) }; Write-Json (Get-Facts) }
    'Reload' { Write-Json (Invoke-Reload (Read-Order)) }
    'Close' { Write-Json (Invoke-Close (Read-Order)) }
    'Clean' { Write-Json (Invoke-Clean (Read-Order)) }
    'SignIns' { Write-Json ([ordered]@{ found = @(Get-SignIns (Get-SignInRoots (Get-Player))) }) }
    'Run' { Invoke-Agent }
    'Install' { Install-Agent }
    'Uninstall' { Uninstall-Agent }
    'SeatOn' { Write-Json (Install-Seat) }
    'SeatOff' { Write-Json (Uninstall-Seat) }
    'Programs' { Write-Json (Update-Programs) }
    'Prepare' { Write-Json (Invoke-Prepare) }
    'Warm' { Write-Json (Invoke-Warm) }
    'Ready' { Write-Json (Invoke-Ready (Read-Order)) }
  }
} finally { if ($needsLock) { $lock.ReleaseMutex() } }
