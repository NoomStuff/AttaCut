// What the shared splash.cs needs to know about this app. Everything else in the
// splash is the same in AcroClip, AttaCut and Deduup.
using System.Drawing;

internal static class Identity
{
    internal const string Name = "AttaCut";
    internal const string Slug = "attacut";
    // electron-builder's product executable becomes the launcher; Electron runs as this.
    internal const string RuntimeExe = "AttaCut-app.exe";
    internal const string SignalVariable = "ATTACUT_SPLASH_SIGNAL";
    internal static readonly Color Background = Color.FromArgb(18, 22, 25);
    internal static readonly Color Border = Color.FromArgb(38, 42, 45);
    internal static readonly Color Accent = Color.FromArgb(140, 195, 242);
    // Arguments that run a command instead of opening the app, so they skip the splash.
    internal static readonly string[] QuietArguments = new string[] {  };
}
