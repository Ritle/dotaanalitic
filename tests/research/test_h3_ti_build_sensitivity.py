"""Synthetic cases and a pinned TI report check. No provider or registry access."""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT/'tools'/'research'))
import review_h3_ti_build_sensitivity as screen


def draft(mid, sid, start, heroes):
    return dict(matchId=mid, seriesId=sid, isPro=True, startedAtUs=str(start * 10**6),
                completedAtUs=str((start+5)*10**6), leagueId='9',
                players=[dict(slot=k, heroId=h, kills=0)
                         for k,h in zip([0,1,2,3,4,128,129,130,131,132], heroes, strict=True)])


def receipt(at):
    return dict(parsedDateTime=at, statsDateTime=at, fetchedAt='2026-12-01T10:00:00Z')


def index(*paths):
    raw = b'scripts/npc/npc_heroes.txt CRC:00000000 size:16\n'
    return screen.summarize_index(raw + b''.join(p+b' CRC:00000223 size:3\n' for p in paths))


class SensitivityTests(unittest.TestCase):
    def setUp(self):
        self.maps = {'1':draft('1','1',10,range(1,11)), '2':draft('2','2',20,range(11,21)),
                     '3':draft('3','3',100,range(1,11)), '4':draft('4','3',150,range(11,21))}
        self.builds = {'1':'b','2':'a','3':'b','4':'b'}
        self.clocks = {'1':receipt(30),'2':receipt(40)}
        self.profiles = {b:dict(hero='1'*64, scripts='2'*64, outsideUi='3'*64, index=b*64, readyAtUs=1)
                         for b in ('a','b')}
        self.ok = {'3':True, '4':True}

    def run_series(self):
        return screen.assess('3',['3','4'], self.maps, self.builds, self.clocks, self.profiles, self.ok)

    def test_require_complete_series_even_if_one_map_still_passes(self):
        result = self.run_series()
        summary = screen.totals({'3':result})
        self.assertEqual(summary['exact']['individualMaps'], 1)
        self.assertEqual(summary['exact']['wholeMaps'], 0)
        self.assertEqual(summary['index']['wholeMaps'], 0)
        self.assertEqual(summary['outsideUi']['wholeMaps'], 2)
        self.assertEqual(summary['hero']['seriesIds'], ['3'])
        self.ok['4'] = False
        self.assertEqual(screen.totals({'3':self.run_series()})['hero']['wholeMaps'], 0)
        with self.assertRaises(ValueError):
            screen.assess('3',['3'], self.maps, self.builds, self.clocks, self.profiles, self.ok)

    def test_no_late_clock_unknown_header_or_prior_game_in_same_series(self):
        for key in ('parsedDateTime','statsDateTime'):
            self.clocks['2'][key] = 100
            self.assertFalse(self.run_series()['whole']['hero'])
            self.clocks['2'][key] = 99
        self.clocks['2']['fetchedAt'] = None
        self.assertFalse(self.run_series()['whole']['hero'])
        self.clocks['2'] = receipt(30)
        self.maps['2']['completedAtUs'] = '100000000'
        self.assertFalse(self.run_series()['whole']['hero'])
        self.maps['2']['completedAtUs'] = '25000000'
        del self.builds['2']
        self.assertFalse(self.run_series()['whole']['hero'])
        self.builds['2'] = 'a'
        del self.builds['4']
        self.assertFalse(self.run_series()['whole']['hero'])
        self.builds['4'] = 'b'
        self.maps['2']['seriesId'] = '3'
        with self.assertRaises(ValueError):
            self.run_series()

    def test_no_assumption_from_missing_or_late_client_proof(self):
        self.profiles['a']['readyAtUs'] = 100000000
        self.assertFalse(self.run_series()['whole']['hero'])
        self.profiles['a'] = {'readyAtUs':1}
        self.assertFalse(self.run_series()['whole']['outsideUi'])
        del self.profiles['b']
        self.assertFalse(self.run_series()['whole']['exact'])

    def test_map_redundancy_does_not_imply_series_redundancy(self):
        self.maps['5'] = draft('5','2',26,range(11,21))
        self.clocks['5'] = receipt(40)
        self.builds['5'] = 'a'
        result = self.run_series()
        self.assertNotIn('exact',result['dependencies'])
        self.assertEqual(result['dependencies']['outsideUi'],
                         dict(historyMaps=3,historySeries=2,essentialMaps=['1'],essentialSeries=['1','2']))

    def test_kill_history_needs_both_sides_and_window_moves_for_each_map(self):
        for p in self.maps['2']['players'][5:]:
            p['kills'] = None
        self.assertFalse(self.run_series()['whole']['hero'])
        self.maps['2']['players'][5]['kills'] = 0
        self.assertTrue(self.run_series()['whole']['hero'])
        # Inside the window at series start, outside it for the second target.
        self.maps['2']['startedAtUs'] = str(100*10**6 - 90*screen.DAY_US)
        self.assertFalse(self.run_series()['whole']['hero'])
        self.maps['2']['startedAtUs'] = str(150*10**6 - 90*screen.DAY_US)
        self.assertTrue(self.run_series()['whole']['hero'])

    def test_item_or_unknown_change_is_not_ui_only(self):
        base = index()
        for path in (b'panorama/layout/hud/options.vxml_c', b'panorama/styles/hud/menu.vcss_c',
                     b'resource/localization/dota_english.txt'):
            self.assertEqual(base['outsideUi'], index(path)['outsideUi'])
            self.assertNotEqual(base['index'], index(path)['index'])
        for path in (b'scripts/items/items_game.txt', b'panorama/scripts/example.vjs_c',
                     b'maps/dota.vmap_c', b'panorama/layout/logic.txt'):
            self.assertNotEqual(base['outsideUi'], index(path)['outsideUi'])
        self.assertNotEqual(base['scripts'], index(b'scripts/items/items_game.txt')['scripts'])
        with self.assertRaises(ValueError):
            index(b'scripts/npc/npc_heroes.txt')
        with self.assertRaises(ValueError):
            screen.summarize_index(b'scripts/items/items_game.txt CRC:not-a-crc\n')

    def test_outcome_and_team_order_do_not_enter_draft_coverage(self):
        before = self.run_series()
        for k in ('3','4'):
            self.maps[k]['radiantWin'] = True
            self.maps[k]['players'].reverse()
            for p in self.maps[k]['players']:
                p['kills'] = 987
        self.assertEqual(before, self.run_series())


class FrozenReportTests(unittest.TestCase):
    def test_only_complete_candidates_and_no_change_to_calibration(self):
        data = screen.read_pinned(ROOT/'docs/evidence/s3-04-h3-ti-build-sensitivity.json', screen.REPORT_SHA)
        series = data['series']
        self.assertEqual((len(series), sum(len(r['maps']) for r in series.values())), (26,67))
        self.assertEqual(data['policies'], screen.totals(series))
        self.assertEqual(data['policies']['exact']['wholeMaps'], 0)
        self.assertEqual(data['policies']['outsideUi']['seriesIds'], ['1130950','1130974'])
        self.assertEqual(data['policies']['hero']['wholeMaps'], 7)
        self.assertEqual(data['calibrationMapsAdded'], 0)
        self.assertEqual(data['verifiedCommon'], dict(maps=42,wholeSeries=21))
        self.assertFalse(any(data[k] for k in ('targetOutcomesIncluded','trainingPerformed',
                                               'scoringPerformed','independentEvaluation','deployable')))
        for sid, row in series.items():
            self.assertNotIn(sid, ('1130710','1120991'))
            for rule in screen.POLICIES:
                self.assertEqual(row['whole'][rule],all(m['policies'][rule]['covered'] for m in row['maps'].values()))
                for m in row['maps'].values():
                    self.assertTrue(set(m['policies'][rule]['historyIds']).isdisjoint(row['mapIds']))
