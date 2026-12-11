import json
from io import BytesIO
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from urllib.error import HTTPError, URLError

RESEARCH = Path(__file__).resolve().parents[2] / "tools" / "research"
sys.path.insert(0, str(RESEARCH))
from check_h2_organizer_pages import PAGES, compare_pages, digest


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

    def statuses(self, fetch):
        return [row["status"] for row in compare_pages(self.directory, fetch)["pages"]]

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
        self.assertEqual(requested, [PAGES["fissure-2027-january"]])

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
