using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Serialization.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml;

// The only exported coordinates are fixed target IDs, approved field categories and pinned relative file names.
internal static partial class WallachiaScan
{
#if !FOUR_FIELDS
    private const string FirstReportSha = "c803460d1089ddaed9624d67e6b91eb5931e8737352b6568ac5d02117541756f";
#endif
    private sealed class SourceRow
    {
        public string path { get; set; }
        public string sha256 { get; set; }
        public string[] expected { get; set; }
    }
    private static T Resource<T>(string name, string expected)
    {
        using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
        using (var memory = new MemoryStream())
        {
            stream.CopyTo(memory);
            byte[] bytes = memory.ToArray();
            if (expected != null && Sha(bytes) != expected) throw new InvalidDataException("Не совпала контрольная сумма.");
            return Json.Deserialize<T>(Encoding.UTF8.GetString(bytes));
        }
    }

    private static readonly Regex Digits = new Regex(@"(?<![0-9])[1-9][0-9]{5,10}(?![0-9])", RegexOptions.Compiled);
    private static readonly Regex Hex = new Regex(@"\A[0-9a-fA-F]{64}\z");
    private static readonly Regex Pair = new Regex(@"\A\[\s*""(opendota|pandascore)""\s*,\s*""([1-9][0-9]*)""\s*\]\z");
    private static string Field(string key)
    {
        string k = key.Replace("_", "").ToLowerInvariant();
#if FOUR_FIELDS
        if (k=="fetchedat" || k=="knownat" || k=="recordedat" || k=="snapshotat" || k=="completedat" || k=="startedat") return k;
        if (k=="teamname") return "team_name";
        if (k=="providerseriesids") return "series_ids";
#endif
        if (k.EndsWith("sha256",StringComparison.Ordinal) || k=="hash" || k=="fingerprint") return "digest";
        if (k=="seriesid" || k=="seriesids" || k=="providerseriesid") return "series_id";
        if (k=="serieskey" || k=="serieskeys" || k=="canonicalserieskeys" || k=="standaloneserieskeys") return "series_key";
        if (k=="matchid" || k=="matchids" || k=="mapid" || k=="mapids") return "map_id";
        if (k=="leagueid" || k=="leagueids") return "league_id";
        if (k=="accountid" || k=="playerid" || k=="teamid") return "participant_id";
        if (k=="name" || k=="leaguename" || k=="tournamentname") return "name";
        if (k=="id") return "id";
        return "other";
    }

    private sealed class Contexts
    {
        private readonly HashSet<string> targets;
        public readonly Dictionary<string,int> counts = new Dictionary<string,int>();
        public readonly HashSet<string> found = new HashSet<string>();
        public Contexts(HashSet<string> ids) { targets=ids; }
        private void Record(string token, string kind)
        {
            found.Add(token);
            string key=token+"/"+kind;
            int previous; counts.TryGetValue(key,out previous); counts[key]=checked(previous+1);
        }
        public void Inspect(string value, string field, bool jsonString, int nesting)
        {
            if (value.Length < 6) return;
            var numeric=Digits.Matches(value).Cast<Match>().Select(m=>m.Value).Where(targets.Contains).ToArray();
            var seasons=Seasons.Matches(value).Cast<Match>().Select(m=>"season-"+m.Groups[1].Value).ToArray();
            if (numeric.Length+seasons.Length==0) return;
            var tuple = jsonString && value.Length<100 ? Pair.Match(value) : Match.Empty;
            if (tuple.Success && targets.Contains(tuple.Groups[2].Value))
            {
                Record(tuple.Groups[2].Value,field+"/tuple_"+tuple.Groups[1].Value);
                return;
            }
            var trimmed = jsonString ? value.TrimStart() : value;
            if (jsonString && (trimmed.StartsWith("{") || trimmed.StartsWith("[")) && nesting<4)
            {
                // A malformed embedded document must never silently certify absence.
                try
                {
                    var parsed=new Contexts(targets);
                    using (var stream=new MemoryStream(Encoding.UTF8.GetBytes(value)))
                        parsed.ReadJson(stream,nesting+1);
                    found.UnionWith(parsed.found);
                    foreach(var pair in parsed.counts)
                    {
                        int prior; counts.TryGetValue(pair.Key,out prior);
                        counts[pair.Key]=checked(prior+pair.Value);
                    }
                    return;
                }
                catch (XmlException) { field="opaque_embedded"; }
            }
            string kind = field=="digest" && Hex.IsMatch(value) ? "digest/hex64" : field;
            foreach (var id in numeric)
            {
#if FOUR_FIELDS
                var stamp = Regex.Match(value, @"\A\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d\.([0-9]{6})(?:Z|[+-]\d\d(?::?\d\d)?)\z");
                if (stamp.Success && stamp.Groups[1].Value==id) { Record(id,field+"/timestamp_fraction"); continue; }
#endif
                Record(id, kind+(value==id?"/exact":"/substring"));
            }
            foreach (var season in seasons) Record(season,field+"/edition_name");
        }
        public void ReadJson(Stream input, int nesting)
        {
            var quotas = new XmlDictionaryReaderQuotas { MaxDepth=256, MaxStringContentLength=268435456,
                MaxArrayLength=268435456, MaxNameTableCharCount=16777216, MaxBytesPerRead=67108864 };
            using (var reader=JsonReaderWriterFactory.CreateJsonReader(input,quotas))
            {
                reader.MoveToContent();
                Visit(reader,"root",nesting);
                if (reader.MoveToContent()!=XmlNodeType.None) throw new XmlException("Multiple JSON roots");
            }
        }
        private void Visit(XmlDictionaryReader reader,string field,int nesting)
        {
            var type=reader.GetAttribute("type");
            if(type!="object" && type!="array")
            {
                Inspect(reader.ReadElementContentAsString(),field,type=="string",nesting);
                return;
            }
            bool empty=reader.IsEmptyElement;
            reader.ReadStartElement();
            if(empty) return;
            while(reader.MoveToContent()==XmlNodeType.Element)
            {
                var key=reader.GetAttribute("item")??reader.LocalName;
                if(type=="object") Inspect(key,"object_key",false,nesting);
                Visit(reader,type=="array"?field:Field(key),nesting);
            }
            reader.ReadEndElement();
        }
    }

    private static bool IsLink(string path) { return (File.GetAttributes(path) & FileAttributes.ReparsePoint)!=0; }
    private static Stream OpenFieldSource(string path)
    {
#if FOUR_FIELDS
        if (Path.GetExtension(path).Equals(".log",StringComparison.OrdinalIgnoreCase))
        {
            using (var input=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite | FileShare.Delete))
            {
                long end=input.Length;
                if (end>64*1024*1024) throw new IOException("Log too large");
                using (var reader=new BinaryReader(input))
                {
                    byte[] snapshot=reader.ReadBytes((int)end);
                    if (snapshot.Length!=end) throw new IOException("Log truncated during read");
                    return new MemoryStream(snapshot,false);
                }
            }
        }
#endif
        return new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read);
    }
    private static Report ScanFields(string input)
    {
        string root=Path.GetFullPath(input);
        if(!Directory.Exists(Path.Combine(root,".tools")) && Directory.Exists(Path.Combine(root,"dotaanalitic",".tools")))
            root=Path.Combine(root,"dotaanalitic");
        if(!File.Exists(Path.Combine(root,".tools","s304-series-reconciliation-r1.json")))
            throw new IOException("Выберите папку старого проекта dotaanalitic с исходным архивом .tools.");
        var prefix=root.TrimEnd('\\')+"\\";
        var plan=Resource<SourceRow[]>("sources.json",null);
        var manifest=Resource<Manifest>("targets.json",ManifestDigest);
        var ids=new HashSet<string>(manifest.maps.Concat(manifest.openDotaSeries).Concat(manifest.pandaScoreMeetings));
        var report=new Report();
        foreach(var row in plan)
        {
            string file=Path.GetFullPath(Path.Combine(root,row.path));
            if(!file.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("Invalid source path");
            try
            {
                for(string p=file;p!=null && p.Length>=root.Length;p=Path.GetDirectoryName(p))
                    if(IsLink(p)) throw new IOException("Reparse point");
                using(var stream=OpenFieldSource(file))
                {
                    string hash;
                    using(var sha=SHA256.Create()) hash=BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
                    if(row.sha256!=null && hash!=row.sha256)
                    { report.unread.Add(new {row.path,reason="changed",sha256=hash}); continue; }
                    stream.Position=0;
                    var ctx=new Contexts(ids);
                    string textEncoding=null;
                    bool structured=Path.GetExtension(file).Equals(".json",StringComparison.OrdinalIgnoreCase);
                    if(structured)
                    {
                        // The JSON reader takes ownership of the stream and reads incrementally.
                        if(stream.ReadByte()!=239 || stream.ReadByte()!=187 || stream.ReadByte()!=191) stream.Position=0;
                        ctx.ReadJson(stream,0);
                    }
                    else
                    {
                        // Prefer Unicode, including UTF-8 without BOM. Old HTML can use legacy Cyrillic.
                        try
                        {
                            textEncoding=ReadText(stream,new UTF8Encoding(false,true),ctx);
                        }
                        catch(DecoderFallbackException)
                        {
                            stream.Position=0;
                            ctx=new Contexts(ids);
                            textEncoding="assumed-"+ReadText(stream,Encoding.GetEncoding(1251),ctx);
                        }
                    }
                    report.Count("textFiles");
                    var missing=row.expected.Except(ctx.found).OrderBy(s=>s).ToArray();
                    report.hits.Add(new {row.path,sha256=hash,hashPinned=row.sha256!=null,structured,textEncoding,
                        missingExpected=missing,contexts=ctx.counts});
                }
            }
            catch(Exception e)
            {
                if(!FileError(e) && !(e is XmlException) && !(e is FormatException) && !(e is System.Runtime.Serialization.SerializationException)) throw;
                report.unread.Add(new {row.path,reason=e.GetType().Name});
            }
            Console.WriteLine("Проверено источников: "+(report.hits.Count+report.unread.Count)+" / "+plan.Length);
        }
        return report;
    }

    private static string ReadText(Stream stream,Encoding encoding,Contexts ctx)
    {
        using(var reader=new StreamReader(stream,encoding,true,16384,true))
        {
            string line;
            while((line=reader.ReadLine())!=null) ctx.Inspect(line,"text_untyped",false,0);
            return reader.CurrentEncoding.WebName;
        }
    }
}
