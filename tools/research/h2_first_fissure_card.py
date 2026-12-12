"""Archive distinct pre-start FISSURE documents with their original receipts."""

from datetime import datetime
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory


def first_card(archive, candidate, catalogue_sha, cutoff, read, now):
    url = candidate["url"]
    target = archive / sha256(url.encode()).hexdigest()

    def verified(directory, expected_sha=None):
        receipt = directory / "receipt.json"
        source = directory / "fissure-2027-january.source"
        raw = receipt.read_bytes()
        data = json.loads(raw)
        observed = datetime.fromisoformat(data["observedAt"])
        original_cutoff = datetime.fromisoformat(data["cutoffAt"])
        if (data["format"] != "h2-first-fissure-card-v1" or data["url"] != url
                or observed.utcoffset() is None or original_cutoff.utcoffset() is None or observed >= original_cutoff
                or data["sourceSha256"] != sha256(source.read_bytes()).hexdigest()
                or (expected_sha is not None and data["sourceSha256"] != expected_sha)):
            raise ValueError("invalid_first_card")
        if observed >= cutoff:
            return {"status": "window_closed"}
        return {"status": "archived", "sourcePath": str(source), "sourceSha256": data["sourceSha256"],
                "observedAt": data["observedAt"], "receiptPath": str(receipt), "receiptSha256": sha256(raw).hexdigest()}

    if now() >= cutoff:
        return {"status": "window_closed"}
    first = verified(target) if target.exists() else None
    if first is not None and first["status"] == "window_closed":
        return first
    body, observed = read(url)
    if observed >= cutoff or now() >= cutoff:
        return {"status": "window_closed"}
    if not body:
        raise ValueError("empty_first_card")
    data = {"format": "h2-first-fissure-card-v1", "url": url, "observedAt": observed.isoformat(),
            "cutoffAt": cutoff.isoformat(), "catalogueSha256": catalogue_sha,
            "startDate": candidate["startDate"], "endDate": candidate["endDate"],
            "sourceSha256": sha256(body).hexdigest()}
    source_sha = data["sourceSha256"]
    if first is not None and first["sourceSha256"] == source_sha:
        return first
    destination = target if first is None else target / "revisions" / source_sha
    destination.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent) as temporary:
        staged = Path(temporary) / "card"
        staged.mkdir()
        (staged / "fissure-2027-january.source").write_bytes(body)
        (staged / "receipt.json").write_bytes((json.dumps(data, indent=2) + "\n").encode())
        try:
            staged.rename(destination)
        except OSError:
            if not destination.is_dir():
                raise
            # A concurrent publisher may have installed a complete directory first.
    result = verified(destination, source_sha if first is not None else None)
    if first is None and result["status"] == "archived" and result["sourceSha256"] != source_sha:
        # Another poll installed the first version while this response was in flight.
        return first_card(archive, candidate, catalogue_sha, cutoff, lambda _: (body, observed), now)
    if first is not None and result["status"] == "archived":
        result["firstVersion"] = first
    return result
