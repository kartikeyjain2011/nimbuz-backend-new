// Asks Steam, through Valve's own developer kit, which of the given games the signed-in account owns: ISteamApps::BIsSubscribedApp.
// Runs as the player for a moment. It never sees who the account is, and only gets the numbers of games that are installed here.
//   SteamOwned.exe <session> <appid,appid,...>   ->  %LOCALAPPDATA%\Nimbuz\owned-<session>.txt: "<appid>=1|0" ... "end"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

static class SteamOwned
{
    const string Kit = "steam_api64.dll";
    [DllImport(Kit, CallingConvention = CallingConvention.Cdecl)] static extern int SteamAPI_InitFlat(byte[] why);
    [DllImport(Kit, CallingConvention = CallingConvention.Cdecl)] [return: MarshalAs(UnmanagedType.I1)] static extern bool SteamAPI_Init();
    [DllImport(Kit, CallingConvention = CallingConvention.Cdecl)] static extern void SteamAPI_Shutdown();
    [DllImport(Kit, CallingConvention = CallingConvention.Cdecl, EntryPoint = "SteamAPI_SteamApps_v008")] static extern IntPtr Apps8();
    [DllImport(Kit, CallingConvention = CallingConvention.Cdecl, EntryPoint = "SteamAPI_SteamApps_v009")] static extern IntPtr Apps9();
    [DllImport(Kit, CallingConvention = CallingConvention.Cdecl)] [return: MarshalAs(UnmanagedType.I1)] static extern bool SteamAPI_ISteamApps_BIsSubscribedApp(IntPtr apps, uint app);

    static bool Start()
    {
        try { return SteamAPI_InitFlat(new byte[1024]) == 0; } catch (EntryPointNotFoundException) { }
        return SteamAPI_Init();
    }
    static IntPtr Apps()
    {
        try { return Apps8(); } catch (EntryPointNotFoundException) { }
        return Apps9();
    }

    static int Main(string[] a)
    {
        if (a.Length != 2 || !Regex.IsMatch(a[0], "^[A-Za-z0-9_-]{1,64}$") || !Regex.IsMatch(a[1], "^[0-9,]{1,4000}$")) return 2;
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Nimbuz"), file = Path.Combine(dir, "owned-" + a[0] + ".txt");
        Directory.CreateDirectory(dir);
        // Valve's own example app: every account has it, so it can ask about others
        Environment.SetEnvironmentVariable("SteamAppId", "480");
        Environment.SetEnvironmentVariable("SteamGameId", "480");
        if (!Start()) return 3;
        try
        {
            IntPtr apps = Apps();
            if (apps == IntPtr.Zero) return 4;
            var said = new StringBuilder();
            foreach (string id in a[1].Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries)) said.Append(id).Append('=').Append(SteamAPI_ISteamApps_BIsSubscribedApp(apps, uint.Parse(id)) ? '1' : '0').Append("\r\n");
            File.WriteAllText(file + ".tmp", said + "end\r\n");
            if (File.Exists(file)) File.Delete(file);
            File.Move(file + ".tmp", file);
            return 0;
        }
        finally { SteamAPI_Shutdown(); }
    }
}
