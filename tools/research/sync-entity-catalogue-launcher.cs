using System;
using System.Diagnostics;
using System.IO;

// Built as a Windows application, so Task Scheduler never creates a console for it.
internal static class CatalogueLauncher
{
    private static int Main(string[] args)
    {
        if (args.Length != 2 || (args[1] != "pc1" && args[1] != "pc2")) return 2;
        try
        {
            string script = Path.GetFullPath(args[0]);
            if (!String.Equals(Path.GetFileName(script), "sync-entity-catalogue.ps1", StringComparison.OrdinalIgnoreCase)
                || !File.Exists(script)) return 3;
            string powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
                @"WindowsPowerShell\v1.0\powershell.exe");
            var start = new ProcessStartInfo(powershell,
                "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"" + script + "\" -Origin " + args[1])
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = Path.GetDirectoryName(script)
            };
            using (var child = Process.Start(start))
            {
                if (child == null) return 4;
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception)
        {
            return 4;
        }
    }
}
