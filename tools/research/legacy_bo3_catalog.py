"""Screen the pinned two-PC catalogue for series references without emitting result values."""
import argparse
import csv
import gzip
import hashlib
import io
import json
import re
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

CATALOG = "e936d10c420aa5196e6df749ba8eefa734f5d15a55cf6019f6f91626f2312bf0"
PANEL = "9668b68cb4b59ac5d3a2099ec89d2bdc301c5e369aaf1fe50e2c1c2e1dff06f6"
EVENTS = {"12548": r"epic[\W_]*league", "12906": r"singapore", "14173": r"stockholm",
          "14268": r"the[\W_]+international\b|\bti[\W_]*(?:11|2022)\b",
          "14417": r"arlington", "13994": r"dubai", "14388": r"malaysia", "14391": r"riyadh"}
FIELDS = {
    "map": {"mapid", "mapids", "matchid", "matchids", "opendotamatchid", "opendotamatchids"},
    "series": {"seriesid", "seriesids", "opendotaseriesid", "opendotaseriesids"},
    "meeting": {"meetingid", "meetingids", "fixtureid", "pandascoreid", "pandascorereference",
                "pandascorematchid", "pandascoremeetingid", "pandascoremeetingids"},
    "edition": {"leagueid", "leagueids", "editionid", "editionids", "opendotaleagueid"},
}
OUTCOME = {"winner", "winnerid", "winnerteamid", "winningteam", "winningteamid", "radiantwin",
           "radiantscore", "direscore", "serieswinner", "score", "results", "placement", "standings"}
MAX_MEMBER = 96 * 1024 * 1024


def digest(body):
    return hashlib.sha256(body).hexdigest()


def verified_json(path, expected):
    body = path.read_bytes()
    if digest(body) != expected:
        raise ValueError("input SHA-256 mismatch")
    return json.loads(body)


def key(value):
    return str(value).lower().replace("_", "").replace("-", "")


class Screen:
    def __init__(self, rows):
        self.ids = defaultdict(set)
        for r in rows:
            for kind, values in (("edition", [r["editionId"]]), ("meeting", [r["meetingId"]]),
                                 ("series", [r["seriesId"]]), ("map", r["mapIds"])):
                for value in filter(None, values):
                    self.ids[value].add(kind)
        # Restrict the search to exact numeric tokens and literal widths present in this panel.
        grouped = defaultdict(list)
        for value in sorted(self.ids):
            grouped[value[:3]].append(value[3:])
        variants = [prefix + "(?:" + "|".join(tails) + ")" for prefix, tails in grouped.items()]
        self.tokens = re.compile(rb"(?<![a-zA-Z0-9])(?:" + "|".join(variants).encode() + rb")(?![a-zA-Z0-9])")
        self.names = {e: re.compile(pattern.encode()) for e, pattern in EVENTS.items()}

    def event_names(self, data):
        lower = data.lower()
        for edition, pattern in self.names.items():
            if edition == "14268":
                if b"international" not in lower and b"ti" not in lower:
                    continue
            elif (b"epic" if edition == "12548" else pattern.pattern) not in lower:
                continue
            if pattern.search(lower):
                yield edition

    def inspect(self, data, name, findings, depth=0):
        if depth > 4:
            findings.add(("gap", "nesting_limit"))
            return
        if data.startswith(b"PK\x03\x04"):
            total = 0
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                for item in archive.infolist():
                    if item.is_dir():
                        continue
                    total += item.file_size
                    if item.file_size > MAX_MEMBER or total > 4 * MAX_MEMBER or item.flag_bits & 1:
                        findings.add(("gap", "unread_archive_member"))
                        continue
                    self.inspect(archive.read(item), item.filename, findings, depth + 1)
            return
        if data.startswith(b"\x1f\x8b"):
            with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
                payload = stream.read(MAX_MEMBER + 1)
            if len(payload) > MAX_MEMBER:
                findings.add(("gap", "gzip_limit"))
            else:
                self.inspect(payload, name.removesuffix(".gz"), findings, depth + 1)
            return
        if b"\x00" in data[:512] and not data.startswith((b"\xff\xfe", b"\xfe\xff")):
            findings.add(("gap", "binary_member"))
            return
        if data.startswith((b"\xff\xfe", b"\xfe\xff")):
            data = data.decode("utf-16").encode()
        name_bytes = name.encode()
        for edition in self.event_names(name_bytes):
            findings.add(("name_reference", edition))
        for edition in self.event_names(data):
            findings.add(("name_reference", edition))
        found = {m.group().decode() for m in self.tokens.finditer(data)}
        for m in self.tokens.finditer(name_bytes):
            findings.add(("path_token", m.group().decode()))
        if not found:
            return
        classified = set()

        def field(field_name, value, object_has_result):
            if isinstance(value, bool) or not isinstance(value, (str, int)):
                return
            number = str(value)
            if number not in found:
                if isinstance(value, str) and len(value) > 5:
                    for m in self.tokens.finditer(value.encode()):
                        token = m.group().decode()
                        findings.add(("untyped_token", token))
                return
            typed = [k for k in self.ids[number] if field_name in FIELDS[k]]
            if typed:
                for kind in typed:
                    findings.add(("result_field_same_record" if object_has_result else "typed_reference", kind, number))
            else:
                findings.add(("other_field_with_result" if object_has_result else "other_field",
                              field_name if re.fullmatch(r"[a-z]{1,48}", field_name) else "unknown", number))
            classified.add(number)

        def walk(node, parent="", result=False):
            if isinstance(node, dict):
                has_result = any(key(k) in OUTCOME and v is not None for k, v in node.items())
                for k, v in node.items():
                    walk(v, key(k), has_result)
            elif isinstance(node, list):
                for v in node:
                    walk(v, parent, result)
            else:
                field(parent, node, result)

        if data.lstrip(b"\xef\xbb\xbf \t\r\n")[:1] in (b"{", b"["):
            try:
                walk(json.loads(data))
            except (UnicodeError, ValueError, RecursionError):
                findings.add(("gap", "unparsed_structured_text"))
        elif name.lower().endswith(".csv"):
            text = data.decode("utf-8-sig")
            for record in csv.DictReader(io.StringIO(text)):
                walk(record)
        for number in found - classified:
            findings.add(("untyped_token", number))


def catalog_body(entry, root, cache):
    locations = [cache / entry["sha256"]] + [root / p["path"] for p in entry["sourcePaths"]]
    for path in locations:
        if not any(path.resolve().is_relative_to(d) for d in (root, cache)):
            raise ValueError("location outside input roots")
        if path.is_file() and path.stat().st_size == entry["bytes"]:
            candidate = path.read_bytes()
            if digest(candidate) == entry["sha256"]:
                return candidate
    return None


def dependency(entry):
    return all("site-packages/" in p["path"] or p["path"].endswith("s304-py313-install_only.tar.gz")
               for p in entry["sourcePaths"])


def scan(catalog, panel, root, cache):
    screen = Screen(panel["rows"])
    entries = []
    for f in catalog["files"]:
        sha = f["sha256"]
        refs = f["sourcePaths"]
        kinds = set()
        if f.get("exclusion") or not f.get("location"):
            status = "excluded" if f.get("exclusion") else "unavailable"
        else:
            body = catalog_body(f, root, cache)
            if body is None:
                status = "missing_copy"
            elif dependency(f):
                status = "software_dependency"
            else:
                status = "screened"
                for ref in refs:
                    name = ref["path"].encode()
                    for m in screen.tokens.finditer(name):
                        kinds.add(("path_token", m.group().decode()))
                    for e in screen.event_names(name):
                        kinds.add(("name_reference", e))
                screen.inspect(body, refs[0]["path"], kinds)
        entries.append({"sha256": sha, "pcs": sorted({r["pc"] for r in refs}), "status": status,
                        "findings": sorted(kinds)})
    return {"format": "historical-bo3-archive-reference-screen-v1", "catalogSha256": CATALOG,
            "panelSha256": PANEL, "statusCounts": dict(Counter(e["status"] for e in entries)),
            "entries": entries, "registeredSeries": 0}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("catalog", "panel", "root", "cache", "output"):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    report = scan(verified_json(args.catalog, CATALOG), verified_json(args.panel, PANEL),
                  args.root.resolve(), args.cache.resolve())
    data = (json.dumps(report, separators=(",", ":"), sort_keys=True) + "\n").encode()
    with args.output.open("xb") as out:
        out.write(data)
    print(digest(data), report["statusCounts"])
