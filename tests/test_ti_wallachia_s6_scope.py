import copy
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("edition_screen", Path(__file__).resolve().parents[1] / "tools/research/ti-wallachia-s6-scope.py")
screen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(screen)


class BracketClockTest(unittest.TestCase):
    def test_disputed_first_start_requires_separate_map_clock(self):
        slug,digest = screen.SOURCES["18920"]
        data = screen.scope.load(screen.scope.EVIDENCE+"s3-09-"+slug+"-membership.json.gz",digest)
        node = next(n for n in data["valve"]["data"]["nodes"] if n["series"]=="1037104")
        fixture = next(f for f in data["fixtures"]["data"] if f["id"]=="1268718")
        part = copy.deepcopy(data)
        part["valve"]["data"]["nodes"] = [node]
        part["fixtures"]["data"] = [fixture]
        timestamp = screen.dt.datetime.fromisoformat(fixture["firstStart"].replace("Z","+00:00")).timestamp()
        second = max(m["start_time"] for m in data["maps"]["data"] if m["match_id"] in node["maps"])
        for clocks in [None,{fixture["id"]:[timestamp]},{fixture["id"]:[timestamp,second+61]}]:
            with self.assertRaises(AssertionError):
                screen.scope.meetings(part,screen.normalized,clocks)
        rows,_ = screen.scope.meetings(part,screen.normalized,{fixture["id"]:[timestamp,second+24]})
        self.assertEqual(rows[0]["firstStartDeltaSeconds"],2303)

    def test_three_sources_and_exclusions_replay(self):
        report = screen.calculate()
        self.assertEqual([(e["observed"],e["upper"]) for e in report["editions"].values()],[(57,49),(46,34)])
        self.assertEqual((report["upper"],report["required"],report["denominator"]),(104,104,130))
        self.assertFalse(report["registered"])
