using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

internal static partial class WallachiaScan
{
    private static T Embedded<T>(string key, string digest)
    {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(key))
        using (var buffer = new MemoryStream())
        {
            stream.CopyTo(buffer);
            byte[] bytes = buffer.ToArray();
            if (digest != null && Sha(bytes) != digest) throw new InvalidDataException("resource_hash");
            return Json.Deserialize<T>(Encoding.UTF8.GetString(bytes));
        }
    }

    private static string RestoreTool(string root, bool interactive)
    {
        var candidates = new List<string>();
        foreach (var relative in new[] { ".tools/pgsql/bin", ".tools/postgresql/pgsql/bin", ".tools/postgresql/bin" })
            candidates.Add(Path.Combine(root, relative));
        candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "PostgreSQL/16/bin"));
        candidates.AddRange((Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).Where(Path.IsPathRooted));
        foreach (var dir in candidates)
        {
            string exe = Path.Combine(dir, "pg_restore.exe");
            if (File.Exists(exe)) return exe;
        }
        if (interactive)
            using (var dialog = new OpenFileDialog { Title = "Выберите pg_restore.exe из установленного PostgreSQL", Filter = "PostgreSQL|pg_restore.exe" })
                if (dialog.ShowDialog() == DialogResult.OK && Path.GetFileName(dialog.FileName).Equals("pg_restore.exe", StringComparison.OrdinalIgnoreCase))
                    return dialog.FileName;
        return null;
    }

    private sealed class DumpResult
    {
        public int copyTables { get; set; }
        public long screenedRows { get; set; }
        public int skippedPrivateTables { get; set; }
        public SortedDictionary<string,int> matches { get; set; }
        public DumpResult() { matches = new SortedDictionary<string,int>(StringComparer.Ordinal); }
    }

    private static readonly Regex CopyHeader = new Regex(@"^COPY public\.([a-z0-9_]+) \(([a-z0-9_, ]+)\) FROM stdin;$");
    private static readonly Regex PgClock = new Regex(@"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.([0-9]{6})(?:[+-]\d\d(?::\d\d)?)?$");
    private static bool Digit(char c) { return c >= '0' && c <= '9'; }

    private static void CountHit(DumpResult result, string key)
    {
        int count;
        result.matches.TryGetValue(key, out count);
        result.matches[key] = checked(count + 1);
    }

    private static void InspectColumn(string value, string table, string column, string provider, HashSet<string> ids, DumpResult result)
    {
        for (int i = 0; i < value.Length; )
        {
            if (!Digit(value[i])) { i++; continue; }
            int start = i++;
            while (i < value.Length && Digit(value[i])) i++;
            int length = i - start;
            if (length < 6 || length > 10 || value[start] == '0') continue;
            string token = value.Substring(start, length);
            if (!ids.Contains(token)) continue;
            string kind = "other";
            if (length == value.Length)
            {
                if (table == "matches" && column == "id" || table == "provider_ingest_receipts" && column == "provider_match_id" && provider == "opendota" ||
                    table == "training_dataset_maps" && column == "match_id") kind = "opendota_map";
                else if (table == "series" && column == "provider_series_id" && provider == "opendota") kind = "opendota_series";
                else if (table == "journal_provider_result_receipts" && column == "provider_match_id" && provider == "pandascore") kind = "pandascore_meeting";
            }
            if (kind == "other")
            {
                int left = start, right = i;
                while (left > 0 && Uri.IsHexDigit(value[left-1])) left--;
                while (right < value.Length && Uri.IsHexDigit(value[right])) right++;
                int closingQuote = right;
                while (closingQuote < value.Length && value[closingQuote] == '\\') closingQuote++;
                if (right-left == 64 && (left == 0 && right == value.Length ||
                    left > 0 && closingQuote < value.Length && value[left-1] == '"' && value[closingQuote] == '"')) kind = "hex64";
                else if (column == "recorded_at" && length == 6 && PgClock.Match(value).Groups[1].Value == token)
                    kind = "timestamp_fraction";
            }
            CountHit(result, token + "/" + table + "/" + kind);
        }
#if FOUR_EDITIONS
        foreach (Match match in Seasons.Matches(value)) CountHit(result, match.Groups[1].Value.ToLowerInvariant() + "/" + table + "/name");
#else
        if (value.IndexOf("wallachia", StringComparison.OrdinalIgnoreCase) >= 0)
            foreach (Match match in Seasons.Matches(value)) CountHit(result, "season-" + match.Groups[1].Value + "/" + table + "/name");
#endif
    }

    private static DumpResult ScreenDump(string exe, string file, HashSet<string> ids, HashSet<string> allowed)
    {
        if (exe == null) throw new InvalidDataException("pg_restore_missing");
        string selection = "--data-only --schema=public ";
#if FOUR_DUMPS
        selection += "--table=series_provision_batches ";
#endif
        var info = new ProcessStartInfo(exe, selection + "--file=- \"" + file + "\"") {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8
        };
        using (var child = Process.Start(info))
        {
            child.BeginErrorReadLine();
            try
            {
                var result = new DumpResult();
                string table = null, line;
                string[] cols = null;
                bool skip = false;
                int providerIndex = -1;
                while ((line = child.StandardOutput.ReadLine()) != null)
                {
                    if (table == null)
                    {
                        if (line.StartsWith("INSERT INTO ", StringComparison.Ordinal)) throw new InvalidDataException("insert_dump");
                        if (!line.StartsWith("COPY ", StringComparison.Ordinal)) continue;
                        var header = CopyHeader.Match(line);
                        if (!header.Success) throw new InvalidDataException("copy_header");
                        table = header.Groups[1].Value;
                        skip = table == "app_users" || table.StartsWith("auth_", StringComparison.Ordinal);
                        if (skip) result.skippedPrivateTables++;
                        // Only export names from the versioned allowlist, including for future schemas.
                        if (!allowed.Contains(table)) table = "other_table";
                        cols = header.Groups[2].Value.Split(new[] { ", " }, StringSplitOptions.None);
                        providerIndex = Array.IndexOf(cols, "provider");
                        result.copyTables++;
                        continue;
                    }
                    if (line == @"\.") { table = null; continue; }
                    if (skip) continue;
                    string[] values = line.Split('\t');
                    if (values.Length != cols.Length) throw new InvalidDataException("copy_row");
                    string provider = providerIndex < 0 ? null : values[providerIndex];
#if FOUR_DUMPS
                    if (table != "series_provision_batches") throw new InvalidDataException("unexpected_table");
                    for (int i = 0; i < cols.Length; i++)
                    {
                        var matches = Regex.Matches(values[i], @"(?<![0-9])994000(?![0-9])");
                        if (matches.Count == 0) continue;
                        string key = (cols[i]=="plan" ? "plan/" : "other_column/") + Sha(Encoding.UTF8.GetBytes(values[i]));
                        foreach (Match m in matches) CountHit(result,key);
                    }
#else
                    for (int i = 0; i < cols.Length; i++) InspectColumn(values[i], table, cols[i], provider, ids, result);
#endif
                    result.screenedRows++;
                }
                child.WaitForExit();
                if (child.ExitCode != 0 || table != null || result.copyTables == 0) throw new InvalidDataException("incomplete_public_copy");
                return result;
            }
            finally { if (!child.HasExited) { child.Kill(); child.WaitForExit(); } }
        }
    }

    private static Report ScanArchives(string input, bool interactive, string[] suppliedPaths = null)
    {
        string root = Path.GetFullPath(input);
        if (suppliedPaths == null && !Directory.Exists(Path.Combine(root, ".tools")) && Directory.Exists(Path.Combine(root, "dotaanalitic/.tools")))
            root = Path.Combine(root, "dotaanalitic");
        if (suppliedPaths == null && !Directory.Exists(Path.Combine(root, ".tools"))) throw new IOException("Выберите папку проекта с каталогом .tools.");
        string exe = RestoreTool(root, interactive);
        var paths = suppliedPaths ?? Embedded<string[]>("archives.json", null);
        var tables = new HashSet<string>(Embedded<string[]>("tables.json", null));
        var target = Embedded<Manifest>("targets.json", ManifestDigest);
        var ids = new HashSet<string>(target.maps.Concat(target.openDotaSeries).Concat(target.pandaScoreMeetings));
        var seen = new Dictionary<string,DumpResult>();
#if FOUR_DUMPS
        var pins = Embedded<Dictionary<string,string>>("pins.json",null);
#endif
        var report = new Report();
        foreach (string path in paths)
        {
            string file = Path.GetFullPath(Path.Combine(root, path));
            if (!file.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("path");
            try
            {
                for (string p = file; p != null && p.Length >= root.Length; p = Path.GetDirectoryName(p))
                    if ((File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) throw new IOException("link");
                using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var hash = SHA256.Create())
                {
                    string sha256 = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                    report.hits.Add(new { path, sha256, bytes = stream.Length });
#if FOUR_DUMPS
                    if (pins[path] != sha256) throw new InvalidDataException("changed_dump");
#endif
                    if (path.EndsWith(".dump", StringComparison.OrdinalIgnoreCase) && !seen.ContainsKey(sha256))
                    {
                        Console.WriteLine("Проверка дампа " + path);
                        seen.Add(sha256, ScreenDump(exe, file, ids, tables));
                    }
                }
            }
            catch (Exception e)
            {
                if (!FileError(e) && !(e is InvalidDataException) && !(e is System.ComponentModel.Win32Exception)) throw;
                report.unread.Add(new { path, reason = e is InvalidDataException ? e.Message : e.GetType().Name });
            }
        }
        report.dumpProfiles = seen;
        return report;
    }
}
