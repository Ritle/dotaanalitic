using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;

internal static partial class WallachiaScan
{
    private sealed class ReceiptPlan
    {
        public string path { get; set; }
        public string fileSha { get; set; }
        public string rawSha { get; set; }
        public string map { get; set; }
        public string series { get; set; }
        public string token { get; set; }
        public string[] logs { get; set; }
    }

    private static XmlDocument ParseReceipt(byte[] bytes)
    {
        var document = new XmlDocument { XmlResolver = null };
        using (var reader = JsonReaderWriterFactory.CreateJsonReader(bytes, XmlDictionaryReaderQuotas.Max))
            document.Load(reader);
        return document;
    }

    private static bool ExactNumber(XmlNode parent, string key, string expected)
    {
        var nodes = parent.SelectNodes(key);
        return nodes.Count == 1 && nodes[0].Attributes["type"].Value == "number" && nodes[0].InnerText == expected;
    }

    private static object InspectReceipt(string root, ReceiptPlan row)
    {
        string file = Path.GetFullPath(Path.Combine(root, row.path));
        if (!file.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("unexpected_path");
        for (string p = file; p != null && p.Length >= root.Length; p = Path.GetDirectoryName(p))
            if ((File.GetAttributes(p) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("linked_file");
        byte[] envelope = File.ReadAllBytes(file);
        if (Sha(envelope) != row.fileSha) throw new InvalidDataException("file_hash_mismatch");
        var regex = new Regex("(?<![0-9])" + row.token + "(?![0-9])");
        var utf8 = new UTF8Encoding(false, true);
        string text = utf8.GetString(envelope);
        if (regex.Matches(text).Count != 2) throw new InvalidDataException("envelope_count");

        var wrapper = ParseReceipt(utf8.GetBytes(text.TrimStart('\ufeff')));
        var bodies = wrapper.SelectNodes("//*[@type='string']").Cast<XmlNode>()
            .Select(node => node.InnerText)
            .Where(value => value.Contains(row.token) && Sha(utf8.GetBytes(value)) == row.rawSha).ToArray();
        if (bodies.Length != 1 || regex.Matches(bodies[0]).Count != 2) throw new InvalidDataException("raw_body_binding");
        var map = ParseReceipt(utf8.GetBytes(bodies[0])).DocumentElement;
        if (!ExactNumber(map, "match_id", row.map) || !ExactNumber(map, "series_id", row.series))
            throw new InvalidDataException("native_identity");
        var fields = new Dictionary<string, int>();
        foreach (string log in row.logs)
        {
            var events = map.SelectNodes("players[@type='array']/item[@type='object']/" +
                log + "[@type='array']/item[@type='object']");
            int count = events.Cast<XmlNode>().Count(item => ExactNumber(item, "ehandle", row.token));
            if (count != 1) throw new InvalidDataException("ward_fields");
            fields.Add("players[]." + log + "[].ehandle", count);
        }
        return new { row.path, row.fileSha, row.rawSha, row.map, row.series, row.token, fields };
    }

    private static Report ScanReceipts(string input)
    {
        string root = Path.GetFullPath(input);
        if (!Directory.Exists(Path.Combine(root, ".tools")) && Directory.Exists(Path.Combine(root, "dotaanalitic", ".tools")))
            root = Path.Combine(root, "dotaanalitic");
        if (!Directory.Exists(Path.Combine(root, ".tools")))
            throw new DirectoryNotFoundException("Выберите папку проекта со старого ПК, где находится .tools.");
        ReceiptPlan[] plan;
        using (var resource = Assembly.GetExecutingAssembly().GetManifestResourceStream("receipts.json"))
        using (var reader = new StreamReader(resource))
            plan = Json.Deserialize<ReceiptPlan[]>(reader.ReadToEnd());
        var report = new Report();
        foreach (var row in plan)
        {
            try
            {
                report.hits.Add(InspectReceipt(root, row));
                report.Count("textFiles");
            }
            catch (InvalidDataException e) { report.unread.Add(new { row.path, reason = e.Message }); }
            catch (Exception e)
            {
                if (!FileError(e) && !(e is XmlException) && !(e is DecoderFallbackException)) throw;
                report.unread.Add(new { row.path, reason = e.GetType().Name });
            }
        }
        return report;
    }
}
