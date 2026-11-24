import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from review_h3_birmingham_build import CHUNK, overlap, receipt_range


def draft(series, start, end, reversed_sides=False):
    slots = [0, 1, 2, 3, 4, 128, 129, 130, 131, 132]
    heroes = list(range(1, 11))
    if reversed_sides:
        heroes = heroes[5:] + heroes[:5]
    return dict(seriesId=series, startedAtUs=str(start), completedAtUs=str(end),
                players=[dict(slot=s, heroId=h) for s,h in zip(slots, heroes)])


class BirminghamBuildTests(unittest.TestCase):
    def test_exact_build_allows_swapped_sides(self):
        self.assertEqual(overlap(draft('1',1,10),draft('2',11,15,True),'6725','6725'),
                         dict(radiantAlly=10, direAlly=10, opposing=25))

    def test_excludes_same_series_equal_cutoff_and_unknown_or_different_builds(self):
        for series, end, a, b in [('2',9,'a','a'), ('1',11,'a','a'), ('1',9,None,None), ('1',9,'a','b')]:
            with self.subTest(series=series,end=end,a=a,b=b), self.assertRaises(ValueError):
                overlap(draft(series,1,end),draft('2',11,15),a,b)

    def test_range_requires_the_requested_slice(self):
        text = f'HTTP/1.1 206 Partial Content\nContent-Range: bytes 0-{CHUNK-1}/{2*CHUNK}\nContent-Length: {CHUNK}\nETag: "abc"\n'
        self.assertEqual(receipt_range(text,0),('"abc"',2*CHUNK))
        with self.assertRaises(ValueError):
            receipt_range(text,CHUNK)
