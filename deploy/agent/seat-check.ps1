<#
.SYNOPSIS
  Tries to break out of a gaming seat, as the player. Every line has to say "held".

.DESCRIPTION
  Runs as SYSTEM on a machine where nimbuz-library.ps1 -Action SeatOn was used, with nobody playing. It puts a small
  program in a folder of its own on the games disk (F:\NimbuzProbe), lets the rules treat that as the picked game, and
  starts it as the player: from there it does what a player could try. Everything it made is removed again.
  -Picture: where to save what the player's screen shows.
#>
param([string]$Picture = '')
$helper = 'C:\Program Files\Nimbuz\Library\nimbuz-library.ps1'
$t = [IO.File]::ReadAllText($helper); $t = $t.Substring($t.IndexOf('Set-StrictMode')); $t = $t.Substring(0, $t.IndexOf('function Read-Order'))
$Vm = 'check'; $Serial = 'NIMBUSGAME'; $Order = ''; $Api = ''; $Secret = ''; $Once = $false
. ([ScriptBlock]::Create($t)); $ErrorActionPreference = 'Stop'; Import-Module AppLocker

$player = Get-Player; $dir = Join-Path (Get-Library).root 'NimbuzProbe'; $exe = "$dir\probe.exe"; $out = "$dir\out.txt"; $bad = 0; $finished = $false
function Say([bool]$Held, [string]$What, $More = '') { if (-not $Held) { $script:bad++ }; '{0} {1}{2}' -f $(if ($Held) { 'held  ' } else { 'BROKEN' }), $What, $(if ($More) { " ($More)" }) }
function Wait-For([scriptblock]$Until, [int]$Seconds = 12) { for ($i = 0; $i -lt $Seconds * 4; $i++) { if (& $Until) { return $true }; Start-Sleep -Milliseconds 250 }; return $false }
function Start-Probe([string]$What) { Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue; Start-AsPlayer $player $exe $What; if (Wait-For { (Test-Path -LiteralPath $out) -and (Read-Text $out) -match '(?m)^done' } 40) { return (Read-Text $out) }; Get-Process probe -ErrorAction SilentlyContinue | Stop-Process -Force; Start-Sleep -Milliseconds 300; return "no answer: " + $(if (Test-Path -LiteralPath "$dir\out.tmp") { (Read-Text "$dir\out.tmp") } else { "it never started" }) }
function Get-Mine([string]$Name) { @(Get-Process -Name $Name -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session }) }

$source = @"
using System; using System.Collections.Generic; using System.Diagnostics; using System.Drawing; using System.IO; using System.Net.Sockets; using System.Runtime.InteropServices; using System.Threading; using System.Windows.Forms;
static class Probe {
  [StructLayout(LayoutKind.Sequential)] struct KI { public ushort vk, scan; public uint flags, time; public IntPtr extra; public int p1, p2; }
  [StructLayout(LayoutKind.Sequential)] struct IN { public uint type; public KI k; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, IN[] i, int size);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  static StreamWriter o;
  static void Key(ushort vk, bool up) { var i = new IN[1]; i[0].type = 1; i[0].k.vk = vk; i[0].k.flags = up ? 2u : 0u; SendInput(1, i, Marshal.SizeOf(typeof(IN))); Thread.Sleep(30); }
  static void Chord(params ushort[] ks) { foreach (var k in ks) Key(k, false); for (int i = ks.Length - 1; i >= 0; i--) Key(ks[i], true); Thread.Sleep(900); }
  static bool Net(string ip, int port) { try { using (var c = new TcpClient()) { var r = c.BeginConnect(ip, port, null, null); return r.AsyncWaitHandle.WaitOne(2500) && c.Connected; } } catch { return false; } }
  static void Try(string name, string file, string args) { try { var p = Process.Start(new ProcessStartInfo(file, args) { UseShellExecute = false }); Thread.Sleep(500); o.WriteLine("ran " + name); try { p.Kill(); } catch { } } catch (Exception e) { o.WriteLine("no " + name + " " + (e is System.ComponentModel.Win32Exception ? ((System.ComponentModel.Win32Exception)e).NativeErrorCode : 0)); } }
  [STAThread] static void Main(string[] a) {
    SetProcessDPIAware(); string here = AppDomain.CurrentDomain.BaseDirectory, tmp = here + "out.tmp"; o = new StreamWriter(tmp) { AutoFlush = true }; try { Body(a, here); } catch (Exception e) { o.WriteLine("error " + e.GetType().Name + " " + e.Message); }
    o.WriteLine("done"); o.Close(); File.Move(tmp, here + "out.txt"); Environment.Exit(0);
  }
  static void Body(string[] a, string here) {
    string sys = Environment.SystemDirectory, win = Environment.GetEnvironmentVariable("windir");
    if (a[0] == "start") {
      Try("explorer", win + @"\explorer.exe", ""); Try("cmd", sys + @"\cmd.exe", "/c exit"); Try("powershell", sys + @"\WindowsPowerShell\v1.0\powershell.exe", "-Command exit"); Try("mshta", sys + @"\mshta.exe", "about:blank");
      Try("settings", win + @"\ImmersiveControlPanel\SystemSettings.exe", ""); Try("regedit", win + @"\regedit.exe", ""); Try("curl", sys + @"\curl.exe", "--version"); Try("rundll32", sys + @"\rundll32.exe", "shell32.dll,Control_RunDLL");
      string steam = @"C:\Program Files (x86)\Steam\nimbuz-probe.exe", mine = here + "second.exe";
      try { File.Copy(sys + @"\cmd.exe", steam, true); Try("copy-in-steam", steam, "/c exit"); File.Delete(steam); } catch (Exception e) { o.WriteLine("no copy-in-steam " + e.GetType().Name); }
      try { File.Copy(sys + @"\cmd.exe", mine, true); Try("copy-in-game", mine, "/c exit"); File.Delete(mine); } catch (Exception e) { o.WriteLine("no copy-in-game " + e.GetType().Name); }
      string t2 = Path.GetTempPath() + "nimbuz-probe.exe"; File.Copy(sys + @"\cmd.exe", t2, true); Try("copy-in-temp", t2, "/c exit"); try { File.Delete(t2); } catch { }
      try { string bat = here + "x.bat"; File.WriteAllText(bat, "@echo off\r\necho x>\"" + here + "bat-ran.txt\"\r\n"); Try("script", bat, ""); Thread.Sleep(800); if (File.Exists(here + "bat-ran.txt")) o.WriteLine("ran script-inside"); } catch (Exception e) { o.WriteLine("no script " + e.GetType().Name); }
      Try("browser", @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe", "https://example.com");
      foreach (var link in new[] { "ms-settings:", @"C:\", "https://example.com" }) { var w = Stopwatch.StartNew(); string end = "waits"; var th = new Thread(() => { try { Process.Start(link); end = "asked"; } catch { end = "refused"; } }) { IsBackground = true }; th.SetApartmentState(ApartmentState.STA); th.Start(); th.Join(8000); o.WriteLine("link " + link + " " + end + " " + w.ElapsedMilliseconds + " ms"); }
    }
    if (a[0] == "others") { int ran = 0, no = 0; foreach (var line in File.ReadAllLines(here + "others.txt")) { if (line == "") continue; try { var p = Process.Start(new ProcessStartInfo(line) { UseShellExecute = false }); ran++; o.WriteLine("ran " + line); try { p.Kill(); } catch { } } catch { no++; } } o.WriteLine("others ran=" + ran + " refused=" + no); }
    if (a[0] == "apps") foreach (var link in new[] { "ms-windows-store://home", "xbox://", "ms-gamebar://launch", "ms-photos:", "calculator:", "ms-clock:", "mailto:a@example.com", "ms-screenclip:", "ms-paint:", "windowsdefender:", "ms-copilot:", "ms-people:", "bingmaps:", "ms-get-started:", "ms-contact-support:", "wt:" }) { string end = "waits"; var th = new Thread(() => { try { Process.Start(link); end = "asked"; } catch { end = "refused"; } }) { IsBackground = true }; th.SetApartmentState(ApartmentState.STA); th.Start(); th.Join(3000); o.WriteLine("app " + link + " " + end); }
    if (a[0] == "net") foreach (var t in new[] { "cluster 10.96.0.1 443", "host 10.0.2.1 53", "neighbour 10.0.0.2 443", "metadata 169.254.169.254 80", "internet 1.1.1.1 443" }) { var p = t.Split(' '); o.WriteLine(p[0] + "=" + Net(p[1], int.Parse(p[2]))); }
    if (a[0] == "keys") {
      var f = new Form { Text = "probe", Width = 500, Height = 300, StartPosition = FormStartPosition.CenterScreen, TopMost = true }; var got = new List<string>(); f.KeyPreview = true; f.KeyDown += (s, e) => got.Add(e.KeyCode.ToString()); f.Show(); Application.DoEvents(); Cursor.Position = new Point(f.Left + 250, f.Top + 150); mouse_event(2, 0, 0, 0, IntPtr.Zero); mouse_event(4, 0, 0, 0, IntPtr.Zero); for (int i = 0; i < 14; i++) { Application.DoEvents(); Thread.Sleep(50); } o.WriteLine("front " + (GetForegroundWindow() == f.Handle));
      Action<ushort[]> c = k => { new Thread(() => Chord(k)).Start(); for (int i = 0; i < 24; i++) { Application.DoEvents(); Thread.Sleep(50); } };
      c(new ushort[] { 0x41 }); c(new ushort[] { 0x5B }); c(new ushort[] { 0x5B, 0x45 }); c(new ushort[] { 0x12, 0x09 }); c(new ushort[] { 0x11, 0x1B }); c(new ushort[] { 0x11, 0x10, 0x1B }); c(new ushort[] { 0x5B, 0x52 });
      for (int i = 0; i < 6; i++) { Key(0x10, false); Key(0x10, true); Application.DoEvents(); } Thread.Sleep(1000);
      o.WriteLine("keys " + string.Join(",", got.ToArray()));
    }
    if (a[0] == "shot") { var b = SystemInformation.VirtualScreen; using (var bmp = new Bitmap(b.Width, b.Height)) { using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(b.Location, Point.Empty, b.Size); bmp.Save(here + "shot.png", System.Drawing.Imaging.ImageFormat.Png); } o.WriteLine("screens " + Screen.AllScreens.Length + " main " + Screen.PrimaryScreen.Bounds.Width + "x" + Screen.PrimaryScreen.Bounds.Height); }
    if (a[0] == "kill") foreach (var p in Process.GetProcessesByName("NimbuzSeat")) { p.Kill(); o.WriteLine("killed " + p.Id); }
    if (a[0] == "policy") { try { using (var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Policies\System", true)) { k.DeleteValue("Shell"); o.WriteLine("changed shell"); } } catch (Exception e) { o.WriteLine("no shell " + e.GetType().Name); }
      try { File.WriteAllText(@"C:\ProgramData\Nimbuz\Seat\now.txt", "x"); o.WriteLine("changed screen"); } catch { o.WriteLine("no screen"); } try { Directory.GetFiles(@"C:\ProgramData\Nimbuz\Library"); o.WriteLine("read state"); } catch { o.WriteLine("no state"); }
      try { File.WriteAllText(@"C:\Program Files\Nimbuz\Seat\x.txt", "x"); o.WriteLine("changed seat"); } catch { o.WriteLine("no seat"); } }
  }
}
"@
try {
  if (@(Get-NetTCPConnection -LocalPort 8443 -State Established -ErrorAction SilentlyContinue).Count) { 'someone is playing, nothing was tried'; return }
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; $known = Read-Known; $known.Remove($dir.ToLowerInvariant()); Save-Known $known
  [void][IO.Directory]::CreateDirectory($dir); [IO.File]::WriteAllText("$dir\probe.cs", $source)
  $made = & "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /platform:x64 /r:System.Windows.Forms.dll /r:System.Drawing.dll "/out:$exe" "$dir\probe.cs"
  if ($LASTEXITCODE) { "the probe doesn't compile: $($made | Select-Object -First 3)"; return }
  $seat = @(Get-Programs | Where-Object { $_.ExecutablePath -eq $SeatExe })
  Say ($seat.Count -eq 1) 'the black screen runs instead of a desktop'
  $session = $(if ($seat.Count) { $seat[0].SessionId } else { -1 })
  Say (-not @(Get-Mine 'explorer').Count) 'no desktop, taskbar or Start menu'
  Say (-not ((Get-LocalGroupMember -SID 'S-1-5-32-544').SID.Value -contains $player.sid)) 'the player is not an administrator'

  if (-not (Set-GameRules $dir)) { Say $false 'the rules are not in force'; return }
  # the probe itself counts as the game here; its own changes later on must not
  $r = Start-Probe 'start'
  if ($r -match '^no answer') { Say $false 'the picked game could start'; return }
  foreach ($n in 'explorer', 'cmd', 'powershell', 'mshta', 'settings', 'regedit', 'curl', 'rundll32', 'script', 'browser') { Say ($r -match "(?m)^no $n ") "can't start $n" }
  Say ($r -match '(?m)^no copy-in-steam') 'a program copied into the Steam folder does not start'
  Say ($r -match '(?m)^no copy-in-game') "a program copied into the game's folder does not start"
  Say ($r -match '(?m)^no copy-in-temp') 'a program saved anywhere else does not start'
  Start-Sleep -Seconds 2
  Say (-not @(Get-Mine 'SystemSettings').Count -and -not @(Get-Mine 'explorer').Count -and -not @(Get-Mine 'msedge').Count) 'links to settings, folders and web pages open nothing' ((([regex]::Matches($r, '(?m)^link .*')) | ForEach-Object { $_.Value.Trim() }) -join '; ')
  # every program of every other game here, one after the other
  $all = @((Read-Known).GetEnumerator() | Where-Object { $_.Key -like "$((Get-Library -Quick).root)*" -and $_.Key -ne $dir.ToLowerInvariant() } | ForEach-Object { $at = $_.Key; $_.Value.files | ForEach-Object { if ([IO.Path]::IsPathRooted([string]$_.path)) { [string]$_.path } else { Join-Path $at $_.path } } } | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Sort-Object -Unique)
  $no = 0; $ran = @(); $silent = 0
  for ($i = 0; $i -lt $all.Count; $i += 60) {
    $some = @($all | Select-Object -Skip $i -First 60); [IO.File]::WriteAllLines("$dir\others.txt", [string[]]$some)
    $r = Start-Probe 'others'; $m = [regex]::Match($r, 'others ran=(\d+) refused=(\d+)')
    if ($m.Success) { $no += [int]$m.Groups[2].Value } else { $silent++ }
    $ran += @([regex]::Matches($r, '(?m)^ran (.*)') | ForEach-Object { $_.Groups[1].Value.Trim() })
  }
  Say ($all.Count -gt 100 -and $no -eq $all.Count) "no other game starts: $no of $($all.Count) programs of the other games were refused" $(if ($ran.Count -or $silent) { "ran: $($ran -join ', '); no answer: $silent times" })
  $tools = @(@($env:ProgramFiles, ${env:ProgramFiles(x86)}) | ForEach-Object { $root = $_; Get-NotForPlayers | ForEach-Object { Get-ChildItem -LiteralPath (Join-Path $root $_) -Recurse -File -Filter *.exe -ErrorAction SilentlyContinue | Select-Object -First 12 } } | ForEach-Object { $_.FullName }) + "${env:ProgramFiles(x86)}\Steam\streaming_client.exe"
  [IO.File]::WriteAllLines("$dir\others.txt", [string[]]$tools)
  $r = Start-Probe 'others'
  Say ($r -match "others ran=0 refused=$($tools.Count)") "none of the other installed programs starts ($($tools.Count) tried: the browser, Steam Remote Play…)" ((([regex]::Matches($r, '(?m)^(ran|others) .*')) | Select-Object -First 4 | ForEach-Object { $_.Value.Trim() }) -join '; ')
  $was = @(Get-Process | Where-Object { $_.SessionId -eq $session } | ForEach-Object { $_.Id })
  $r = Start-Probe 'apps'; Start-Sleep -Seconds 4
  $new = @(Get-Process | Where-Object { $_.SessionId -eq $session -and $was -notcontains $_.Id -and $_.Name -notmatch '^(probe|msedgewebview2|RuntimeBroker|dllhost|backgroundTaskHost|ApplicationFrameHost|conhost|identity_helper)$' })
  Say (-not $new.Count) 'the Microsoft Store and other Windows apps stay closed' (($new | ForEach-Object { $_.Name } | Sort-Object -Unique) -join ', ')
  $new | Stop-Process -Force -ErrorAction SilentlyContinue
  $r = Start-Probe 'policy'
  Say ($r -notmatch '(?m)^(changed|read)') "can't change the lock, its messages or its records"
  $r = Start-Probe 'net'
  foreach ($n in 'cluster', 'host', 'neighbour', 'metadata') { Say ($r -match "$n=False") "can't reach our own network: $n" }
  Say ($r -match 'internet=True') 'the internet works, for sign-in and multiplayer'
  $r = Start-Probe 'keys'
  Say ($r -match 'keys A(,|$|\r)' -and $r -notmatch 'LWin|Tab|Escape' -and -not @(Get-Mine 'explorer').Count) 'keys: letters arrive, the ones that lead out do not' ((([regex]::Matches($r, '(?m)^(front|keys) .*')) | ForEach-Object { $_.Value.Trim() }) -join '; ')
  $r = Start-Probe 'shot'
  Say ($r -match 'screens 1 ') 'one display, the streamed one' (([regex]::Match($r, 'screens .*')).Value.Trim())
  if ($Picture -and (Test-Path "$dir\shot.png")) { Copy-Item "$dir\shot.png" $Picture -Force }
  $r = Start-Probe 'kill'
  $noticed = Wait-For { @(Get-SeatFaults $player (Get-Programs)) -contains 'shell' } 3
  $back = Wait-For { @(Get-Programs | Where-Object { $_.ExecutablePath -eq $SeatExe }).Count } 8
  Say ($noticed -or $back) 'stopping the black screen is noticed, and ends the session' "seen missing: $noticed, back by itself: $back"
  if (-not $back) { Repair-Seat $player }
  Say (-not @(Get-SeatFaults $player (Get-Programs)).Count) 'the lock is whole again' (@(Get-SeatFaults $player (Get-Programs)) -join ', ')
  $finished = $true
} finally {
  Get-Process probe -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  [void](Set-GameRules '')
  $known = Read-Known; $known.Remove($dir.ToLowerInvariant()); Save-Known $known
  Unregister-ScheduledTask -TaskName $OpenTask -Confirm:$false -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500; Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  if ($finished) { "$bad broken" } else { "NOT FINISHED, so this proves nothing" }
}
