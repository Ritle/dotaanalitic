import json
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.message import Message
from io import BytesIO
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Barrier
import unittest
from urllib.error import HTTPError, URLError

RESEARCH = Path(__file__).resolve().parents[2] / "tools" / "research"
sys.path.insert(0, str(RESEARCH))
from check_h2_organizer_pages import ESL_CARD_LINK, FISSURE_EVENTS, PAGES, check_fissure_catalogue, compare_pages, digest, read_linked_edition
from h2_first_fissure_card import first_card


def catalogue(props):
    state = json.dumps({"page": "/events", "props": {"pageProps": props}})
    return f'<script type="application/json" id="__NEXT_DATA__">{state}</script>'.encode()


class OrganizerPagesTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.pages = {}
        for key, url in PAGES.items():
            contents = ('<div class="News_body__abc">Dota 2 tournament dates for 2027'
                        if key.startswith("fissure") else '<div class="elementor-element-2282283">Season 31')
            body = ('<header>Menu</header>' + contents + '<a href="/schedule">Event</a>'
                    '<script>old</script><img src="calendar.png"></div>').encode()
            self.pages[url] = body
            (self.directory / (key + ".source")).write_bytes(body)
            review = {"key": key, "url": url, "sourceSha256": digest(body)}
            (self.directory / (key + ".review.json")).write_text(json.dumps(review), encoding="utf-8")
        self.pages[FISSURE_EVENTS] = catalogue({"liveUpcomingEvents": []})

    def test_january_candidates_use_only_current_events_and_overlapping_dates(self):
        dota = {"discipline": "dota", "slug": "event-27", "startDate": "2027-01-16", "endDate": "2027-01-19"}
        events = [dota, dict(dota, discipline="cs"), dict(dota, startDate="2027-01-18"), dict(dota, endDate=None)]
        check = lambda rows: check_fissure_catalogue(lambda url: catalogue({"liveUpcomingEvents": rows, "pastEvents": [dota]}))
        empty = check([])
        self.assertEqual((empty["status"], empty["candidateCount"]), ("no_candidate", 0))
        report = check(events)
        self.assertEqual((report["status"], report["liveUpcomingCount"], report["candidateCount"], report["unresolvedCount"]),
                         ("review_catalogue", 4, 1, 1))
        self.assertEqual(report["candidates"][0]["url"], FISSURE_EVENTS + "/event-27")
        self.assertEqual(check([dict(dota, slug="../other")])["unresolvedCount"], 1)

    def test_incomplete_catalogue_is_distinct_from_an_empty_list(self):
        for body in [b"unavailable", catalogue({"pastEvents": []}), catalogue({"liveUpcomingEvents": None})]:
            self.assertEqual(check_fissure_catalogue(lambda url: body)["status"], "review_layout")
        def offline(url):
            raise TimeoutError()
        self.assertEqual(check_fissure_catalogue(offline)["status"], "source_unavailable")

    def test_reviewed_card_requires_a_current_candidate_and_matching_original(self):
        key = "fissure-2027-january"
        card = FISSURE_EVENTS + "/test-event"
        original = b"synthetic reviewed fixtures"
        review = {"key": key, "url": card, "publication": "complete_main_event", "sourceSha256": digest(original)}
        (self.directory / (key + ".source")).write_bytes(original)
        path = self.directory / (key + ".review.json")
        path.write_text(json.dumps(review))
        events = [{"slug": "test-event", "discipline": "dota", "startDate": "2027-01-09", "endDate": "2027-01-17"}]
        self.pages[card] = original
        requests = []
        def capture(url):
            requests.append(url)
            return self.pages[url]
        def check(listings):
            requests.clear()
            self.pages[FISSURE_EVENTS] = catalogue({"liveUpcomingEvents": listings})
            return compare_pages(self.directory, capture, keys=[key])["pages"][0]
        self.assertEqual(check([])["status"], "review_event_page")
        self.assertEqual(requests, [FISSURE_EVENTS])
        self.assertEqual(check(events + [dict(events[0], slug="other")])["catalogue"]["status"], "review_catalogue")
        self.pages[card] += b" changed"
        changed = check(events)
        self.assertEqual((changed["status"], changed["catalogue"]["status"]), ("document_changed", "review_catalogue"))
        path.write_text(json.dumps(dict(review, url=card + "?other")))
        self.assertEqual(check(events)["status"], "invalid_reference")
        self.assertEqual(requests, [])

    def test_candidate_archive_retries_and_checks_actual_receive_time(self):
        key = "fissure-2027-january"
        card = FISSURE_EVENTS + "/test-event"
        archive = self.directory / "first-cards"
        deadline = datetime(2027, 1, 15, tzinfo=timezone.utc)
        earliest = datetime(2027, 1, 8, 10, tzinfo=timezone.utc)
        clock = earliest - timedelta(hours=1)
        self.pages[FISSURE_EVENTS] = catalogue({"liveUpcomingEvents": [
            {"slug": "test-event", "discipline": "dota", "startDate": "2027-01-09", "endDate": "2027-01-17"}]})
        def check(fetch):
            page = compare_pages(self.directory, fetch, keys=[key], archive=archive,
                                 deadline=deadline, now=lambda: clock)["pages"][0]
            return page["catalogue"]["firstCards"][0]
        def late(url):
            nonlocal clock
            if url == card:
                clock = earliest
                return b"too late"
            return self.pages[url]
        self.assertEqual(check(self.pages.__getitem__)["status"], "capture_incomplete")
        self.assertEqual(check(late)["status"], "window_closed")
        self.assertEqual(check(self.pages.__getitem__)["status"], "window_closed")
        self.assertFalse(archive.exists())
        clock = earliest - timedelta(minutes=10)
        self.pages[card] = b"first publication"
        first = check(self.pages.__getitem__)
        self.assertEqual(first["observedAt"], clock.isoformat())
        self.assertEqual(first["sourceSha256"], digest(self.pages[card]))
        self.assertEqual(check(self.pages.__getitem__), first)
        first_receipt = Path(first["receiptPath"]).read_bytes()
        clock += timedelta(minutes=1)
        self.pages[card] = b"second publication with schedule"
        second = check(self.pages.__getitem__)
        self.assertEqual(second["observedAt"], clock.isoformat())
        self.assertEqual(second["sourceSha256"], digest(self.pages[card]))
        self.assertNotEqual(second["receiptSha256"], first["receiptSha256"])
        self.assertEqual(second["firstVersion"], {k: v for k, v in first.items() if k != "url"})
        self.assertEqual(Path(first["receiptPath"]).read_bytes(), first_receipt)
        clock += timedelta(minutes=1)
        self.assertEqual(check(self.pages.__getitem__), second)
        before = sorted(archive.rglob("receipt.json"))
        self.assertEqual(check(late)["status"], "window_closed")
        self.assertEqual(sorted(archive.rglob("receipt.json")), before)
        clock = earliest - timedelta(minutes=1)
        Path(first["sourcePath"]).write_bytes(b"damaged")
        self.assertEqual(check(self.pages.__getitem__)["status"], "capture_incomplete")
        self.assertEqual(Path(first["sourcePath"]).read_bytes(), b"damaged")

    def test_reviewed_card_uses_only_the_archive_observation_before_cutoff(self):
        key = "fissure-2027-january"
        card = FISSURE_EVENTS + "/test-event"
        original = b"synthetic reviewed fixtures"
        (self.directory / (key + ".source")).write_bytes(original)
        (self.directory / (key + ".review.json")).write_text(json.dumps({
            "key": key, "url": card, "publication": "complete_main_event", "sourceSha256": digest(original)
        }))
        self.pages[FISSURE_EVENTS] = catalogue({"liveUpcomingEvents": [
            {"slug": "test-event", "discipline": "dota", "startDate": "2027-01-09", "endDate": "2027-01-17"}]})
        self.pages[card] = original
        earliest = datetime(2027, 1, 8, 10, tzinfo=timezone.utc)
        clock = earliest
        requests = []
        archive = self.directory / "archives"

        def capture(url):
            requests.append(url)
            return self.pages[url]

        def check(fetch):
            return compare_pages(self.directory, fetch, keys=[key], archive=archive,
                                 deadline=earliest + timedelta(hours=1), now=lambda: clock)["pages"][0]

        self.assertEqual(check(capture)["status"], "watch_deadline_reached")
        self.assertEqual(requests, [FISSURE_EVENTS])
        self.assertFalse(archive.exists())
        clock = earliest - timedelta(milliseconds=1)

        def crosses_cutoff(url):
            nonlocal clock
            if url == card:
                clock = earliest
            return capture(url)

        self.assertEqual(check(crosses_cutoff)["status"], "watch_deadline_reached")
        self.assertFalse(archive.exists())
        clock = earliest - timedelta(seconds=1)
        requests.clear()
        still_current = check(capture)
        self.assertEqual(still_current["catalogue"]["status"], "reviewed_candidate")
        self.assertEqual(still_current["observedSha256"], still_current["catalogue"]["firstCards"][0]["sourceSha256"])
        self.assertEqual(requests, [FISSURE_EVENTS, card])
        self.pages[card] = b"revised schedule"
        changed = check(capture)
        self.assertEqual(changed["status"], "document_changed")
        self.assertEqual(changed["observedSha256"], digest(self.pages[card]))

    def test_concurrent_first_card_publishes_one_complete_copy(self):
        archive = self.directory / "race"
        barrier = Barrier(2)
        now = datetime.now(timezone.utc)
        candidate = {"url": FISSURE_EVENTS + "/race", "startDate": "2027-01-09", "endDate": "2027-01-17"}
        def publish(body):
            def read(url):
                barrier.wait(timeout=5)
                return body, now
            return first_card(archive, candidate, digest(b"catalogue"), now + timedelta(hours=1), read, lambda: now)
        with ThreadPoolExecutor(max_workers=2) as pool:
            a, b = pool.map(publish, [b"first", b"second"])
        original, revised = sorted([a, b], key=lambda result: "firstVersion" in result)
        self.assertEqual(revised["firstVersion"], original)
        self.assertEqual({a["sourceSha256"], b["sourceSha256"]}, {digest(b"first"), digest(b"second")})
        for result in [a, b]:
            self.assertEqual(result["sourceSha256"], digest(Path(result["sourcePath"]).read_bytes()))
            self.assertEqual(result["receiptSha256"], digest(Path(result["receiptPath"]).read_bytes()))
        with ThreadPoolExecutor(max_workers=2) as pool:
            updates = list(pool.map(publish, [b"new schedule", b"new schedule"]))
        self.assertEqual(updates[0], updates[1])
        self.assertEqual(updates[0]["firstVersion"], original)
        self.assertEqual(len(list(archive.rglob("receipt.json"))), 3)

    def statuses(self, fetch):
        return [row["status"] for row in compare_pages(self.directory, fetch)["pages"]]

    def test_only_the_reviewed_unchanged_dl31_link_is_probed(self):
        key = "dreamleague-31"
        body = self.pages[PAGES[key]].replace(b"/schedule", ESL_CARD_LINK.encode())
        (self.directory / (key + ".source")).write_bytes(body)
        review = {"key": key, "url": PAGES[key], "sourceSha256": digest(body)}
        (self.directory / (key + ".review.json")).write_text(json.dumps(review))
        def check(current):
            return compare_pages(self.directory, lambda url: current, keys=[key],
                                 read_edition=lambda: {"status": "previous_edition"})["pages"][0]
        self.assertEqual(check(body)["linkedPage"]["status"], "previous_edition")
        self.assertNotIn("linkedPage", check(body.replace(ESL_CARD_LINK.encode(), b"https://example.org/")))

    def test_event_head_requires_agreeing_title_and_canonical(self):
        def check(season, canonical):
            content = f'<head><title>DreamLeague Season {season}</title><link rel="canonical" href="{canonical}"></head>'
            response = BytesIO((content + '<body>DreamLeague Season 31</body>').encode())
            response.status = 200
            response.headers = Message()
            response.headers["Content-Type"] = "text/html"
            return read_linked_edition(lambda req, timeout: response)
        self.assertEqual(check(28, ESL_CARD_LINK)["status"], "previous_edition")
        changed = check(31, ESL_CARD_LINK)
        self.assertEqual((changed["status"], changed["titleSeason"]), ("review_event_page", "31"))
        self.assertEqual(check(28, "/dreamleague/season31/")["status"], "review_event_page")

    def test_linked_redirect_and_timeout_have_distinct_statuses(self):
        def redirect(req, timeout):
            raise HTTPError(req.full_url, 301, "redirect", {"Location": "https://example.org/"}, BytesIO())
        def timeout_error(req, timeout):
            raise TimeoutError()
        self.assertEqual(read_linked_edition(redirect)["status"], "review_event_page")
        self.assertEqual(read_linked_edition(timeout_error)["status"], "source_unavailable")

    def test_collector_can_read_one_edition_on_an_input_error(self):
        args = [sys.executable, str(RESEARCH / "check_h2_organizer_pages.py"),
                str(self.directory / "missing"), "-", "--edition", "dreamleague-31"]
        result = subprocess.run(args, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 1)
        pages = json.loads(result.stdout)["pages"]
        self.assertEqual([(row["key"], row["status"]) for row in pages], [("dreamleague-31", "invalid_reference")])

    def test_hashes_only_the_scoped_visible_content_and_resources(self):
        for old, new, expected in [(b"Menu", b"News", "section_unchanged"),
                                   (b"old", b"new", "section_unchanged"),
                                   (b">Event", b">January 12 16:00 UTC", "section_changed"),
                                   (b"/schedule", b"/playoffs", "section_changed"),
                                   (b"calendar.png", b"bracket.png", "section_changed")]:
            with self.subTest(old=old):
                self.assertEqual(self.statuses(lambda url: self.pages[url].replace(old, new)), [expected] * 2)

    def test_missing_or_duplicate_section_requires_review(self):
        for fetch in [lambda url: b"<html>temporary page</html>", lambda url: self.pages[url] * 2]:
            self.assertEqual(self.statuses(fetch), ["review_layout"] * 2)

    def test_rejects_damaged_reference_before_request_and_checks_other_page(self):
        (self.directory / "dreamleague-31.source").write_bytes(b"edited")
        requested = []
        def capture(url):
            requested.append(url)
            return self.pages[url]
        self.assertEqual(self.statuses(capture), ["section_unchanged", "invalid_reference"])
        self.assertCountEqual(requested, [PAGES["fissure-2027-january"], FISSURE_EVENTS])

    def test_failed_or_redirected_page_does_not_hide_second_edition(self):
        for error, expected in [(URLError("timeout"), "source_unavailable"),
                                (HTTPError("test", 302, "redirect", {"Location": "/new"}, BytesIO()), "review_redirect")]:
            def capture(url):
                if url == PAGES["fissure-2027-january"]:
                    raise error
                return self.pages[url]
            self.assertEqual(self.statuses(capture), [expected, "section_unchanged"])


if __name__ == "__main__":
    unittest.main()
