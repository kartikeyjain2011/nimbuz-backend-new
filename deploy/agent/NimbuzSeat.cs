// The player's Windows shell on a gaming seat, in place of Explorer: a black screen, and nothing to get anywhere from.
//
//   - no desktop, taskbar, Start menu or notifications ever exist, so nothing has to be cut out of the picture
//   - keys that lead out of a game (Windows, Alt+Tab, Ctrl+Esc, Ctrl+Shift+Esc...) go nowhere
//   - a launcher that was minimised or closed to its tray icon is brought back: there is no taskbar to click on
//   - the streamed display stays the only one
//
// Runs as the player, without rights, and decides nothing: nimbuz-library.ps1 (SYSTEM) opens and closes games, and ends
// the session when this isn't running. It reads C:\ProgramData\Nimbuz\Seat\now.txt, which players can't change.
// Compiled on the machine by nimbuz-library.ps1 -Action SeatOn, so only C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Nimbuz Seat")]
[assembly: AssemblyCompany("Nimbuz")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Seat
{
    [STAThread]
    static void Main()
    {
        bool first;
        var one = new Mutex(true, @"Local\NimbuzSeat", out first);
        if (!first) return;
        Win.SetProcessDPIAware();
        Log.Line("started in session " + Process.GetCurrentProcess().SessionId);
        Shortcuts.Off();
        new Thread(Keys.Run) { IsBackground = true, Priority = ThreadPriority.Highest, Name = "keys" }.Start();
        new Thread(Displays.Run) { IsBackground = true, Name = "displays" }.Start();
        Application.ThreadException += (s, e) => Log.Line("error: " + e.Exception.Message);
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.Run(new Screen());
        GC.KeepAlive(one);
    }
}

/// <summary>What to show, and which launcher to bring back. Line 1: a sentence. Line 2: the launcher. Line 3: the game's folder.</summary>
static class Now
{
    const string Path = @"C:\ProgramData\Nimbuz\Seat\now.txt";
    static DateTime read;
    public static string Text = "", Launcher = "", Folder = "";

    public static bool Changed()
    {
        try
        {
            var at = File.GetLastWriteTimeUtc(Path);
            if (at == read) return false;
            string[] l = File.ReadAllText(Path, Encoding.UTF8).Split('\n');
            Text = l[0].Trim();
            Launcher = l.Length > 1 ? l[1].Trim() : "";
            Folder = l.Length > 2 ? l[2].Trim() : "";
            read = at;
            return true;
        }
        catch { return false; }
    }
}

/// <summary>Behind everything, over all displays. It can't be moved, closed or brought to the front.</summary>
class Screen : Form
{
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer { Interval = 500 };
    readonly Font title = new Font("Segoe UI", 28f, FontStyle.Bold), text = new Font("Segoe UI", 13f);
    int empty, small;
    bool shown, corner;
    Win.RECT seen;

    public Screen()
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        BackColor = Color.Black;
        DoubleBuffered = true;
        Text = "Nimbuz";
        Bounds = SystemInformation.VirtualScreen;
        timer.Tick += (s, e) => Look();
        timer.Start();
    }

    protected override CreateParams CreateParams
    {
        get { var p = base.CreateParams; p.ExStyle |= 0x08000000 | 0x80; return p; } // never active, not in any list of windows
    }
    protected override bool ShowWithoutActivation { get { return true; } }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (e.CloseReason == CloseReason.UserClosing || e.CloseReason == CloseReason.TaskManagerClosing || e.CloseReason == CloseReason.None) e.Cancel = true;
        base.OnFormClosing(e);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x46) // about to change its place: always the last one
        {
            Marshal.WriteIntPtr(m.LParam, IntPtr.Size, new IntPtr(1));
            int flags = Marshal.ReadInt32(m.LParam, 2 * IntPtr.Size + 16);
            Marshal.WriteInt32(m.LParam, 2 * IntPtr.Size + 16, flags & ~0x4);
        }
        if (m.Msg == 0x21) { m.Result = new IntPtr(3); return; } // a click doesn't take the keyboard away from the game
        if (m.Msg == 0x112) return; // no system menu
        base.WndProc(ref m);
        if (m.Msg == 0x7E) Bounds = SystemInformation.VirtualScreen;
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.Clear(Color.Black);
        var main = System.Windows.Forms.Screen.PrimaryScreen.Bounds;
        main.Offset(-Bounds.X, -Bounds.Y);
        using (var green = new SolidBrush(Color.FromArgb(22, 163, 74)))
        using (var grey = new SolidBrush(Color.FromArgb(160, 160, 160)))
        using (var middle = new StringFormat { Alignment = StringAlignment.Center })
        {
            float y = main.Y + main.Height * 0.44f;
            e.Graphics.DrawString("nimbuz", title, green, new RectangleF(main.X, y, main.Width, 60), middle);
            e.Graphics.DrawString(Now.Text, text, grey, new RectangleF(main.X, y + 64, main.Width, 60), middle);
        }
    }

    void Look()
    {
        if (Now.Changed()) { Invalidate(); shown = corner = false; empty = small = 0; }
        if (Bounds != SystemInformation.VirtualScreen) Bounds = SystemInformation.VirtualScreen;
        Refusals();

        IntPtr hidden = IntPtr.Zero;
        bool any = false;
        uint me = (uint)Process.GetCurrentProcess().Id;
        Win.EnumWindows((h, _) =>
        {
            uint pid;
            Win.GetWindowThreadProcessId(h, out pid);
            if (pid == me || !Win.IsWindowVisible(h) || Win.GetWindow(h, 4) != IntPtr.Zero || Win.Cloaked(h) || (Win.GetWindowLong(h, -20) & 0x80) != 0) return true;
            if (Windows_own(h, pid)) { Win.PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); return true; }
            if (Win.IsIconic(h)) { if (hidden == IntPtr.Zero && Win.GetWindowTextLength(h) > 0) hidden = h; return true; }
            Win.RECT r;
            if (Win.GetWindowRect(h, out r) && r.Right - r.Left > 120 && r.Bottom - r.Top > 80) { any = true; seen = r; return false; }
            return true;
        }, IntPtr.Zero);

        if (any)
        {
            empty = small = 0; shown = true;
            Point at = Cursor.Position; // on the X of that window, or next to it
            corner = at.X > seen.Right - 130 && at.X <= seen.Right + 8 && at.Y >= seen.Top - 8 && at.Y < seen.Top + 70;
            return;
        }
        // nothing but black: whatever the player minimised comes back
        if (hidden != IntPtr.Zero)
        {
            if (++small >= 4) { small = 0; Win.ShowWindowAsync(hidden, 9); Win.SetForegroundWindow(hidden); Log.Line("brought a window back"); }
            return;
        }
        // the launcher is still there but shows nothing: the player closed its window (it only went to a tray icon that doesn't
        // exist here). The store is the session, so it ends with it. A store that is changing windows by itself gets longer
        if (!shown || Now.Launcher == "" || GameRuns() || !Running(Now.Launcher)) { empty = 0; return; }
        // while a game is being started, only the X itself counts: that can take a while without any window. Looked at twice a
        // second: on the X it is over after one second at the sign-in, after three while a game is being started
        bool signing = Now.Text.StartsWith("Sign in");
        if (++empty < (corner ? (signing ? 2 : 6) : signing ? 24 : int.MaxValue)) return;
        empty = 0; shown = corner = false;
        foreach (var p in Process.GetProcessesByName(System.IO.Path.GetFileNameWithoutExtension(Now.Launcher))) try { p.Kill(); } catch (Exception e) { Log.Line("launcher: " + e.Message); }
        Log.Line("the player closed the launcher");
    }

    /// <summary>
    /// "This program is blocked": the box Windows opens in the store's name when the store asks for administrator rights, titled
    /// with the refused program. The store stands still until someone presses OK, and behind the picture nobody sees it: it said
    /// yes and no game came. Looked for on its own, because it can lie under other windows.
    /// </summary>
    static void Refusals()
    {
        Win.EnumWindows((h, _) =>
        {
            if (!Win.IsWindowVisible(h)) return true;
            var text = new StringBuilder(400);
            Win.GetClassName(h, text, 64);
            if (text.ToString() != "#32770") return true;
            Win.GetWindowText(h, text, 400);
            string program = text.ToString();
            if (program.Length < 8 || program[1] != ':' || !program.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) return true;
            Win.PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero);
            Log.Line("Windows refused " + program + "; closed its message, so the store goes on");
            return true;
        }, IntPtr.Zero);
    }

    /// <summary>A box of Windows itself, like "your administrator has blocked this program": nobody here can do anything with it.</summary>
    static bool Windows_own(IntPtr h, uint pid)
    {
        var name = new StringBuilder(64);
        Win.GetClassName(h, name, 64);
        if (name.ToString() != "#32770") return false;
        string path = Win.PathOf((int)pid), windows = Environment.GetEnvironmentVariable("windir") + "\\";
        if (path == "" || !path.StartsWith(windows, StringComparison.OrdinalIgnoreCase)) return false;
        Log.Line("closed a box of " + System.IO.Path.GetFileName(path));
        return true;
    }

    static bool GameRuns()
    {
        if (Now.Folder == "") return false;
        foreach (var p in Process.GetProcesses()) if (Win.PathOf(p.Id).StartsWith(Now.Folder.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }
    static bool Running(string exe) { return Process.GetProcessesByName(System.IO.Path.GetFileNameWithoutExtension(exe)).Length > 0; }
}

/// <summary>Keys that lead out of the game are swallowed. Which keys are pressed is never written down.</summary>
static class Keys
{
    static readonly Win.HookProc proc = Look; // kept, or it is collected while Windows still calls it

    public static void Run()
    {
        IntPtr hook = Win.SetWindowsHookEx(13, proc, Win.GetModuleHandle(null), 0);
        Log.Line(hook == IntPtr.Zero ? "KEYS NOT FILTERED: " + Marshal.GetLastWin32Error() : "keys filtered");
        Win.MSG m;
        while (Win.GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { Win.TranslateMessage(ref m); Win.DispatchMessage(ref m); }
    }

    static IntPtr Look(int code, IntPtr w, IntPtr l)
    {
        if (code >= 0)
        {
            int vk = Marshal.ReadInt32(l);
            bool alt = (Marshal.ReadInt32(l, 8) & 0x20) != 0;
            bool leads = vk == 0x5B || vk == 0x5C                        // Windows
                || (alt && (vk == 0x09 || vk == 0x1B || vk == 0x20))     // Alt+Tab, Alt+Esc, Alt+Space
                || (vk == 0x1B && Win.GetAsyncKeyState(0x11) < 0)        // Ctrl+Esc, Ctrl+Shift+Esc
                || vk == 0x2C || vk == 0x5F                              // screen snip, sleep
                || (vk >= 0xA6 && vk <= 0xAC) || (vk >= 0xB4 && vk <= 0xB7); // browser, mail and other start keys
            if (leads)
            {
                // Alt pressed and let go with nothing in between opens a window's menu, and the game would stand still
                if (alt && ((int)w == 0x100 || (int)w == 0x104)) Win.keybd_event(0xE8, 0, 2, IntPtr.Zero);
                return new IntPtr(1);
            }
        }
        return Win.CallNextHookEx(IntPtr.Zero, code, w, l);
    }
}

/// <summary>Shift five times, and its relatives, would open a window that leads to the settings.</summary>
static class Shortcuts
{
    public static void Off()
    {
        Set(0x3A, 0x3B, 8);   // sticky keys
        Set(0x34, 0x35, 8);   // toggle keys
        Set(0x32, 0x33, 24);  // filter keys
        Set(0x36, 0x37, 28);  // mouse keys
        Set(0x42, 0x43, 8 + IntPtr.Size); // high contrast
    }

    static void Set(uint get, uint set, int size)
    {
        IntPtr p = Marshal.AllocHGlobal(64);
        try
        {
            for (int i = 0; i < 64; i++) Marshal.WriteByte(p, i, 0);
            Marshal.WriteInt32(p, size);
            if (!Win.SystemParametersInfo(get, (uint)size, p, 0)) return;
            Marshal.WriteInt32(p, 4, Marshal.ReadInt32(p, 4) & ~(0x4 | 0x8 | 0x1)); // off, and no key turns it on
            Win.SystemParametersInfo(set, (uint)size, p, 0);
        }
        finally { Marshal.FreeHGlobal(p); }
    }
}

/// <summary>The stream shows the virtual display, so it has to be the main one, and alone.</summary>
static class Displays
{
    public static void Run()
    {
        try
        {
            Thread.Sleep(3000);
            for (int round = 0; round < 3; round++)
            {
                string virtualOne = null; bool main = false; int n = 0;
                var d = new Win.DISPLAY_DEVICE(); d.cb = Marshal.SizeOf(typeof(Win.DISPLAY_DEVICE));
                for (uint i = 0; Win.EnumDisplayDevices(null, i, ref d, 0); i++)
                {
                    if ((d.StateFlags & 1) != 0)
                    {
                        n++;
                        if (d.DeviceString.IndexOf("Virtual Display", StringComparison.OrdinalIgnoreCase) >= 0) { virtualOne = d.DeviceName; main = (d.StateFlags & 4) != 0; }
                    }
                    d.cb = Marshal.SizeOf(typeof(Win.DISPLAY_DEVICE));
                }
                Log.Line("displays: " + n + ", streamed one " + (virtualOne == null ? "missing" : main ? "is the main one" : "is not the main one"));
                if (virtualOne == null || (main && n == 1)) return; // the stream host switches a missing one on by itself
                if (!main) { Win.ChangeDisplaySettingsEx(virtualOne, IntPtr.Zero, IntPtr.Zero, 0x10 | 0x1 | 0x10000000, IntPtr.Zero); Win.ChangeDisplaySettingsEx(null, IntPtr.Zero, IntPtr.Zero, 0, IntPtr.Zero); }
                else Process.Start(new ProcessStartInfo(Environment.SystemDirectory + @"\DisplaySwitch.exe", "/internal") { UseShellExecute = false }).WaitForExit(10000);
                Thread.Sleep(3000);
            }
        }
        catch (Exception e) { Log.Line("displays: " + e.Message); }
    }
}

static class Log
{
    static readonly object one = new object();
    public static void Line(string s)
    {
        try
        {
            string dir = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Nimbuz\Logs");
            Directory.CreateDirectory(dir);
            string f = System.IO.Path.Combine(dir, "seat.log");
            lock (one)
            {
                if (File.Exists(f) && new FileInfo(f).Length > 500000) File.Delete(f);
                File.AppendAllText(f, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + s + Environment.NewLine);
            }
        }
        catch { }
    }
}

static class Win
{
    public delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
    public delegate bool EnumProc(IntPtr h, IntPtr l);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr w, l; public uint time; public int x, y; public uint extra; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public uint StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int id, HookProc p, IntPtr module, uint thread);
    [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG m, IntPtr h, uint from, uint to);
    [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG m);
    [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG m);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder name, int max);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint what);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int what);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int how);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SystemParametersInfo(uint what, uint n, IntPtr p, uint save);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplayDevices(string device, uint i, ref DISPLAY_DEVICE d, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettingsEx(string device, IntPtr mode, IntPtr h, uint flags, IntPtr l);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int what, out int value, int size);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, uint flags, StringBuilder name, ref int size);

    public static bool Cloaked(IntPtr h) { int v; return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; }
    public static string PathOf(int pid)
    {
        IntPtr h = OpenProcess(0x1000, false, pid);
        if (h == IntPtr.Zero) return "";
        try { var s = new StringBuilder(1024); int n = 1024; return QueryFullProcessImageName(h, 0, s, ref n) ? s.ToString() : ""; }
        finally { CloseHandle(h); }
    }
}
