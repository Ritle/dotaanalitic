"""Publish the first observed FISSURE event document and its receipt together."""

from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory


def first_card(archive, candidate, catalogue_sha, cutoff, read, now):
    url = candidate["url"]
    target = archive / sha256(url.encode()).hexdigest()
    receipt = target / "receipt.json"
    source = target / "fissure-2027-january.source"

    def verified():
        raw = receipt.read_bytes()
        data = json.loads(raw)
        observed = datetime.fromisoformat(data["observedAt"])
        original_cutoff = datetime.fromisoformat(data["cutoffAt"])
        if (data["format"] != "h2-first-fissure-card-v1" or data["url"] != url
                or observed.utcoffset() is None or original_cutoff.utcoffset() is None or observed >= original_cutoff
                or data["sourceSha256"] != sha256(source.read_bytes()).hexdigest()):
            raise ValueError("invalid_first_card")
        if observed >= cutoff:
            return {"status": "window_closed"}
        return {"status": "archived", "sourcePath": str(source), "sourceSha256": data["sourceSha256"],
                "observedAt": data["observedAt"], "receiptPath": str(receipt), "receiptSha256": sha256(raw).hexdigest()}

    if target.exists():
        return verified()
    if now() >= cutoff:
        return {"status": "window_closed"}
    body, observed = read(url)
    if observed >= cutoff:
        return {"status": "window_closed"}
    if not body:
        raise ValueError("empty_first_card")
    data = {"format": "h2-first-fissure-card-v1", "url": url, "observedAt": observed.isoformat(),
            "cutoffAt": cutoff.isoformat(), "catalogueSha256": catalogue_sha,
            "startDate": candidate["startDate"], "endDate": candidate["endDate"],
            "sourceSha256": sha256(body).hexdigest()}
    archive.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=archive) as temporary:
        staged = Path(temporary) / "card"
        staged.mkdir()
        (staged / source.name).write_bytes(body)
        (staged / receipt.name).write_bytes((json.dumps(data, indent=2) + "\n").encode())
        try:
            staged.rename(target)
        except OSError:
            if not target.is_dir():
                raise
            # A concurrent publisher may have installed a complete directory first.
    return verified()
