"""Project edition-bound outcome-bearing records, including maps outside the BO3 panel."""
import argparse
import gzip
import io
import json
import re
import zipfile
from pathlib import Path

from legacy_bo3_catalog import CATALOG, PANEL, EVENTS, MAX_MEMBER, catalog_body, dependency, digest, key, verified_json

LEAGUE = {"league", "leagueid", "editionid", "opendotaleagueid"}
RESULT = {"radiantwin", "didradiantwin", "winner", "winnerid", "winnerteamid",
          "winningteamid", "radiantscore", "direscore", "standings", "placements"}
SIGNAL = re.compile(rb'"(?:league|league_?id|edition_?id|opendota_?league_?id)"\s*:\s*"?(' +
                    b"|".join(e.encode() for e in EVENTS) + rb')(?!\d)', re.I)


def project(node, records):
    if isinstance(node, dict):
        fields = {key(k): v for k, v in node.items()}
        events = {str(fields[k]) for k in LEAGUE & fields.keys() if str(fields[k]) in EVENTS}
        if events and any(k in fields and fields[k] is not None for k in RESULT):
            def identifier(keys):
                return next((str(fields[k]) for k in keys if k in fields and
                             re.fullmatch(r"[1-9]\d*", str(fields[k]))), "")
            map_id = identifier(("matchid", "mapid", "opendotamatchid", "payloadmapid", "canonicalmatchid"))
            if not map_id and "radiantwin" in fields and re.fullmatch(r"[1-9]\d{9}", str(fields.get("id"))):
                map_id = str(fields["id"])
            series_id = identifier(("providerseriesid", "opendotaseriesid", "seriesid"))
            for event in events:
                records.add((event, map_id, series_id))
        for value in node.values():
            if isinstance(value, (dict, list, str)):
                project(value, records)
    elif isinstance(node, list):
        for value in node:
            if isinstance(value, (dict, list, str)):
                project(value, records)
    elif isinstance(node, str) and node.lstrip().startswith(("{", "[")) and SIGNAL.search(node.encode()):
        try:
            inner = json.loads(node)
        except ValueError:
            return
        project(inner, records)


def inspect(body, records, depth=0):
    if depth > 4:
        return
    if body.startswith(b"PK\x03\x04"):
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            total = 0
            for member in archive.infolist():
                total += member.file_size
                if not member.is_dir() and member.file_size <= MAX_MEMBER and total <= MAX_MEMBER*4 and not member.flag_bits & 1:
                    inspect(archive.read(member), records, depth+1)
    elif body.startswith(b"\x1f\x8b"):
        with gzip.GzipFile(fileobj=io.BytesIO(body)) as file:
            raw = file.read(MAX_MEMBER+1)
        if len(raw) <= MAX_MEMBER:
            inspect(raw, records, depth+1)
    elif body.lstrip(b"\xef\xbb\xbf \t\r\n")[:1] in (b"{", b"[") and (
            SIGNAL.search(body) or (b'\\"' in body and SIGNAL.search(body.replace(b'\\"', b'"')))):
        try:
            node = json.loads(body)
        except (UnicodeError, ValueError):
            return
        project(node, records)


def main(args):
    catalog = verified_json(args.catalog, CATALOG)
    panel = verified_json(args.panel, PANEL)
    map_ids = {m for row in panel["rows"] for m in row["mapIds"]}
    series_ids = {r["seriesId"] for r in panel["rows"] if r["seriesId"]}
    output = []
    root, cache = args.root.resolve(), args.cache.resolve()
    for entry in catalog["files"]:
        if not entry["location"] or dependency(entry):
            continue
        body = catalog_body(entry, root, cache)
        if body is None:
            raise ValueError("missing catalog object " + entry["sha256"])
        records = set()
        inspect(body,records)
        if records:
            output.append({"sha256":entry["sha256"],"records":[{"editionId":e,"mapId":m or None,
                "seriesId":s or None,"panelMap":m in map_ids,"panelSeries":s in series_ids} for e,m,s in sorted(records)]})
    data = (json.dumps({"format":"bo3-legacy-event-record-projection-v1","catalogSha256":CATALOG,
        "panelSha256":PANEL,"files":output}, sort_keys=True,separators=(",",":"))+"\n").encode()
    with args.output.open("xb") as file:
        file.write(data)
    print(digest(data), len(output))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("catalog","panel","root","cache","output"):
        parser.add_argument(name,type=Path)
    main(parser.parse_args())
