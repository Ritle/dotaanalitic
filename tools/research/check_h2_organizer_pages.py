"""Compare reviewed organizer pages and the edition metadata at ESL's reviewed card link."""

import argparse
from datetime import date, datetime, time, timedelta, timezone
from hashlib import sha256
from http.client import HTTPException
from html.parser import HTMLParser
import json
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

from h2_first_fissure_card import first_card


PAGES = {
    "fissure-2027-january": "https://fissure.pro/news/announcing-our-dota-2-tournament-dates-for-2027",
    "dreamleague-31": "https://pro.eslgaming.com/tour/dota2/season26-27/",
}
LIMIT = 2 * 1024 * 1024
ESL_CARD_LINK = "https://pro.eslgaming.com/dreamleague/season28/"
FISSURE_EVENTS = "https://fissure.pro/events"
VOID = set("area base br col embed hr img input link meta param source track wbr".split())


def digest(data):
    return sha256(data).hexdigest()


class EventSection(HTMLParser):
    def __init__(self, key):
        super().__init__()
        self.key = key
        self.stack = []
        self.sections = 0
        self.text = []
        self.targets = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if not self.stack:
            classes = (attrs.get("class") or "").split()
            if self.key == "dreamleague-31":
                selected = "elementor-element-2282283" in classes
            else:
                selected = any(name.startswith("News_body__") for name in classes)
            if tag != "div" or not selected:
                return
            self.sections += 1
        if tag not in VOID:
            self.stack.append(tag)
        if tag in {"a", "img", "iframe", "source"}:
            for name in ("href", "src", "srcset", "data-src"):
                if attrs.get(name):
                    self.targets.append((tag, name, attrs[name]))

    def handle_endtag(self, tag):
        if tag in self.stack:
            index = len(self.stack) - 1 - self.stack[::-1].index(tag)
            del self.stack[index:]

    def handle_data(self, data):
        if self.stack and not any(tag in self.stack for tag in ("script", "style")):
            self.text.append(data)


def parse_section(key, body):
    parser = EventSection(key)
    parser.feed(body.decode("utf-8-sig"))
    parser.close()
    text = " ".join(" ".join(parser.text).split())
    anchor = "Season 31" if key == "dreamleague-31" else "Dota 2 tournament dates for 2027"
    if parser.sections != 1 or parser.stack or anchor not in text:
        raise ValueError("unrecognized_event_section")
    return digest(json.dumps([text, parser.targets], ensure_ascii=False).encode()), [
        value for tag, attr, value in parser.targets if (tag, attr) == ("a", "href")]


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def fetch_page(url):
    request = Request(url, headers={"Accept": "text/html", "User-Agent": "Dota2ProAnalytics/1.0"})
    with build_opener(NoRedirect()).open(request, timeout=15) as response:
        if response.status != 200 or response.headers.get_content_type() != "text/html":
            raise ValueError("unexpected_response")
        body = response.read(LIMIT + 1)
        if len(body) > LIMIT:
            raise ValueError("page_too_large")
        return body


class EditionHead(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_head = False
        self.in_title = False
        self.done = False
        self.title = []
        self.canonical = []

    def handle_starttag(self, tag, attrs):
        if self.done:
            return
        if tag == "head":
            self.in_head = True
        if tag == "body":
            self.done = True
        if self.in_head and tag == "title":
            self.in_title = True
        if self.in_head and tag == "link":
            attrs = dict(attrs)
            if "canonical" in (attrs.get("rel") or "").lower().split():
                self.canonical.append(attrs.get("href"))

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False
        if tag == "head":
            self.done = True

    def handle_data(self, data):
        if self.in_title and not self.done:
            self.title.append(data)


def read_linked_edition(open_request=None):
    request = Request(ESL_CARD_LINK, headers={"Accept": "text/html", "User-Agent": "Dota2ProAnalytics/1.0"})
    open_request = open_request or build_opener(NoRedirect()).open
    observation = {"url": ESL_CARD_LINK}
    try:
        with open_request(request, timeout=12) as response:
            observation["httpStatus"] = response.status
            if response.status != 200 or response.headers.get_content_type() != "text/html":
                return dict(observation, status="review_event_page")
            parser = EditionHead()
            remaining = LIMIT
            while remaining and not parser.done:
                data = response.read(min(8192, remaining))
                if not data:
                    break
                remaining -= len(data)
                # Edition tokens and the reviewed canonical address are ASCII.
                parser.feed(data.decode("latin-1"))
            seasons = re.findall(r"\bDreamLeague\s+Season\s+(\d+)\b", "".join(parser.title), re.I)
            observation["titleSeason"] = seasons[0] if len(seasons) == 1 else None
            observation["canonicalMatchesCardLink"] = parser.canonical == [ESL_CARD_LINK]
            unchanged = parser.done and seasons == ["28"] and observation["canonicalMatchesCardLink"]
            return dict(observation, status="previous_edition" if unchanged else "review_event_page")
    except HTTPError as error:
        observation["httpStatus"] = error.code
        redirect = error.code in {301, 302, 303, 307, 308} and error.headers.get("Location")
        error.close()
        return dict(observation, status="review_event_page" if redirect else "source_unavailable")
    except (OSError, HTTPException, ValueError):
        return dict(observation, status="source_unavailable")


class CatalogueState(HTMLParser):
    def __init__(self):
        super().__init__()
        self.active = False
        self.payloads = []

    def handle_starttag(self, tag, attrs):
        if tag == "script":
            self.active = dict(attrs).get("id") == "__NEXT_DATA__"
            if self.active:
                self.payloads.append([])

    def handle_data(self, data):
        if self.active:
            self.payloads[-1].append(data)

    def handle_endtag(self, tag):
        if tag == "script":
            self.active = False


def check_fissure_catalogue(fetch):
    result = {"url": FISSURE_EVENTS}
    try:
        body = fetch(FISSURE_EVENTS)
    except HTTPError as error:
        result["httpStatus"] = error.code
        error.close()
        return dict(result, status="source_unavailable")
    except (OSError, HTTPException, ValueError):
        return dict(result, status="source_unavailable")
    result["sourceSha256"] = digest(body)
    try:
        parser = CatalogueState()
        parser.feed(body.decode("utf-8-sig"))
        parser.close()
        if parser.active or len(parser.payloads) != 1:
            raise ValueError("unrecognized_catalogue")
        page = json.loads("".join(parser.payloads[0]))
        events = page["props"]["pageProps"]["liveUpcomingEvents"]
        if page["page"] != "/events" or not isinstance(events, list):
            raise ValueError("unrecognized_event_list")
        candidates = []
        unresolved = 0
        for event in events:
            if not isinstance(event, dict):
                unresolved += 1
                continue
            if event.get("discipline") == "cs":
                continue
            try:
                start = date.fromisoformat(event["startDate"])
                end = date.fromisoformat(event["endDate"])
                if end < start:
                    raise ValueError("reversed_dates")
            except (TypeError, KeyError, ValueError):
                unresolved += 1
                continue
            if start > date(2027, 1, 17) or end < date(2027, 1, 9):
                continue
            slug = event.get("slug")
            if event.get("discipline") != "dota" or not isinstance(slug, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", slug):
                unresolved += 1
                continue
            candidates.append({"url": FISSURE_EVENTS + "/" + slug, "startDate": start.isoformat(), "endDate": end.isoformat()})
        return dict(result, status="review_catalogue" if candidates or unresolved else "no_candidate",
                    liveUpcomingCount=len(events), candidateCount=len(candidates), unresolvedCount=unresolved,
                    candidates=candidates[:10])
    except (ValueError, KeyError, TypeError):
        return dict(result, status="review_layout")


def check_reviewed_fissure_card(row, review, fetch, read_card):
    catalogue = check_fissure_catalogue(fetch)
    row["catalogue"] = catalogue
    if not any(card["url"] == row["url"] for card in catalogue.get("candidates", [])):
        if catalogue["status"] in {"source_unavailable", "review_layout"}:
            return catalogue["status"]
        return "review_event_page"
    row["observedSha256"] = digest(read_card(row["url"])[0])
    if row["observedSha256"] != row["reviewedSha256"]:
        return "document_changed"
    if review.get("publication") == "complete_main_event" and catalogue["candidateCount"] == 1 and catalogue["unresolvedCount"] == 0:
        catalogue["status"] = "reviewed_candidate"
    return "document_unchanged"


def capture_candidates(catalogue, archive, deadline, read_card, now):
    results = []
    for candidate in catalogue.get("candidates", []):
        # A calendar date without a published time can begin at midnight in UTC+14.
        first_possible = datetime.combine(date.fromisoformat(candidate["startDate"]), time.min,
                                          tzinfo=timezone(timedelta(hours=14)))
        try:
            result = first_card(archive, candidate, catalogue["sourceSha256"],
                                min(deadline, first_possible), read_card, now)
        except HTTPError as error:
            error.close()
            result = {"status": "capture_incomplete"}
        except (OSError, HTTPException, TypeError, KeyError, ValueError):
            result = {"status": "capture_incomplete"}
        results.append({"url": candidate["url"], **result})
    return results


def compare_pages(directory, fetch=fetch_page, *, keys=PAGES, read_edition=read_linked_edition,
                  archive=None, deadline=None, now=lambda: datetime.now(timezone.utc)):
    if archive is not None and (deadline is None or deadline.utcoffset() is None):
        raise ValueError("capture_deadline_required")
    rows = []
    for key in keys:
        url = PAGES[key]
        row = {"key": key, "url": url}
        rows.append(row)
        try:
            review = json.loads((directory / (key + ".review.json")).read_text("utf-8-sig"))
            original = (directory / (key + ".source")).read_bytes()
            row["reviewedSha256"] = digest(original)
            event_card = key == "fissure-2027-january" and re.fullmatch(
                re.escape(FISSURE_EVENTS) + r"/[A-Za-z0-9_-]{1,120}", review["url"])
            if event_card:
                url = review["url"]
                row["url"] = url
            if (review["key"], review["url"], review["sourceSha256"]) != (key, url, row["reviewedSha256"]):
                raise ValueError("invalid_reference")
            if not event_card:
                row["reviewedSectionSha256"], _ = parse_section(key, original)
        except (OSError, KeyError, TypeError, ValueError):
            row["status"] = "invalid_reference"
            continue
        observed_cards = {}

        def read_card(address):
            if address not in observed_cards:
                body = fetch(address)
                observed_cards[address] = (body, now())
            return observed_cards[address]

        try:
            if event_card:
                row["status"] = check_reviewed_fissure_card(row, review, fetch, read_card)
            else:
                body = fetch(url)
                row["observedSha256"] = digest(body)
                row["observedSectionSha256"], links = parse_section(key, body)
                row["status"] = ("section_unchanged" if row["observedSectionSha256"] == row["reviewedSectionSha256"]
                                 else "section_changed")
                if key == "dreamleague-31" and row["status"] == "section_unchanged" and links == [ESL_CARD_LINK]:
                    row["linkedPage"] = read_edition()
        except HTTPError as error:
            redirected = error.code in {301, 302, 303, 307, 308} and error.headers.get("Location")
            row.update(status="review_redirect" if redirected else "source_unavailable", httpStatus=error.code)
            error.close()
        except (URLError, OSError, HTTPException):
            row["status"] = "source_unavailable"
        except ValueError:
            row["status"] = "review_layout" if "observedSha256" in row else "source_unavailable"
        if key == "fissure-2027-january" and "catalogue" not in row:
            row["catalogue"] = check_fissure_catalogue(fetch)
        if archive is not None and "catalogue" in row:
            catalogue = row["catalogue"]
            catalogue["firstCards"] = capture_candidates(catalogue, archive, deadline, read_card, now)
            if catalogue["status"] == "reviewed_candidate":
                card = catalogue["firstCards"][0]
                if card["status"] != "archived" or card["sourceSha256"] != row["reviewedSha256"]:
                    catalogue["status"] = "review_catalogue"
                    if card["status"] == "archived":
                        row.update(status="document_changed", observedSha256=card["sourceSha256"])
        row["checkedAt"] = now().isoformat()
    return {"format": "h2-organizer-page-check-v1", "pages": rows}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    cli.add_argument("output", help="new report file, or - for JSON on stdout")
    cli.add_argument("--edition", choices=PAGES)
    cli.add_argument("--first-card-directory", type=Path)
    cli.add_argument("--capture-before", type=lambda s: datetime.fromisoformat(s.replace("Z", "+00:00")))
    args = cli.parse_args()
    if bool(args.first_card_directory) != bool(args.capture_before) or (args.capture_before and args.capture_before.utcoffset() is None):
        cli.error("--first-card-directory requires --capture-before with an explicit timezone")
    report = compare_pages(args.directory, keys=[args.edition] if args.edition else PAGES,
                           archive=args.first_card_directory, deadline=args.capture_before)
    if args.output == "-":
        print(json.dumps(report))
    else:
        with Path(args.output).open("x", encoding="utf-8") as output:
            json.dump(report, output, indent=2)
            output.write("\n")
        for page in report["pages"]:
            print(page["key"], page["status"])
    raise SystemExit(int(any(page["status"] in {"source_unavailable", "invalid_reference"}
                             or page.get("linkedPage", {}).get("status") == "source_unavailable"
                             or page.get("catalogue", {}).get("status") == "source_unavailable"
                             or any(card["status"] == "capture_incomplete" for card in page.get("catalogue", {}).get("firstCards", []))
                             for page in report["pages"])))
