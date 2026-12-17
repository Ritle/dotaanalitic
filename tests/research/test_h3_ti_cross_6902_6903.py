import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
from build_h3_development_tables import SLOTS
from review_h3_ti_cross_6902_6903 import (
    ARCHIVE_SHA, EVIDENCE, LEAGUE, REPORT_SHA, TARGETS, check_window, diagnose, digest,
    explorer_queries, read_pinned, stratz_control,
)


def receipt(data, **extra):
    raw = json.dumps(data)
    return dict(body=raw, sha256=digest(raw.encode()), **extra)


def pages(ids, other=None):
    control = [dict(leagueid=LEAGUE, started=len(ids), finished=len(ids), ti_ids=ids,
                    last_before=None, archived=len(ids))]
    if other:
        control.append(other)
    for row in control:
        row['total'] = len(control)
    return {key: receipt(dict(rows=rows, rowCount=len(rows), command='SELECT', err=None), query=q)
            for (key, q), rows in zip(explorer_queries(100, 200).items(), ([], control), strict=True)}


def draft(mid, sid, start):
    return dict(matchId=mid, seriesId=sid, isPro=True, leagueId=LEAGUE, startedAtUs=str(start * 10**6),
                completedAtUs=str((start + 40) * 10**6),
                players=[dict(slot=k, heroId=h) for h, k in enumerate(SLOTS, start=1)])


class TiCrossEventTests(unittest.TestCase):
    def test_external_zero_needs_exact_positive_control(self):
        for ids in ([], ['1'], ['1', '1', '2'], ['1', '3']):
            with self.subTest(ids=ids), self.assertRaisesRegex(ValueError, 'control games'):
                check_window(pages(ids), {'1', '2'}, 100, 200)
        result = check_window(pages(['2', '1']), {'1', '2'}, 100, 200)
        self.assertEqual(result['controlMapIds'], ['1', '2'])
        self.assertEqual(result['externalDrafts'], 0)

    def test_query_tamper_and_truncated_or_nonempty_results_stop_review(self):
        data = pages(['1'])
        with self.assertRaisesRegex(ValueError, 'Different Explorer'):
            check_window(data, {'1'}, 101, 200)
        q = data['earlier.json']['query']
        for total, reason in [(2, 'Incomplete'), (1, 'External drafts')]:
            data['earlier.json'] = receipt(dict(command='SELECT', err=None, rows=[dict(total=total)],
                                                rowCount=1), query=q)
            with self.assertRaisesRegex(ValueError, reason):
                check_window(data, {'1'}, 100, 200)
        data['earlier.json']['body'] += ' '
        with self.assertRaisesRegex(ValueError, 'Different Explorer'):
            check_window(data, {'1'}, 100, 200)

    def test_unfiltered_other_league_or_unfinished_control_requires_review(self):
        other = dict(leagueid='8', started=1, finished=0, archived=1, last_before=None)
        with self.assertRaisesRegex(ValueError, 'Other league'):
            check_window(pages(['1'], other), {'1'}, 100, 200)
        other['leagueid'] = LEAGUE
        other['ti_ids'] = None
        with self.assertRaisesRegex(ValueError, 'Partial TI'):
            check_window(pages(['1'], other), {'1'}, 100, 200)

    def test_incomplete_calendar_cannot_corroborate_zero(self):
        anchor = draft('55', '11', 100)
        control = dict(id=55, leagueId=int(LEAGUE), startDateTime=100)
        def page(**data):
            return receipt(dict(data=data), status=200, url='https://api.stratz.com/graphql')
        fixture = {'stratz-window.json': page(anchor=None, leagues=[]),
                   'stratz-pro.json': page(anchor=control, leagues=[dict(id=8)], known=[]),
                   'stratz-activity.json': page(leagues=[dict(id=8, matches=[])])}
        self.assertFalse(stratz_control(fixture, anchor)['independentCoverage'])
        with self.assertRaisesRegex(ValueError, 'anchor'):
            stratz_control(fixture, draft('55', '11', 101))
        fixture['stratz-activity.json'] = page(leagues=[dict(id=8, matches=[dict(id=56)])])
        with self.assertRaisesRegex(ValueError, 'league coverage'):
            stratz_control(fixture, anchor)

    def test_draft_evidence_uses_first_start_for_both_maps_and_exact_build(self):
        pool = {'1': draft('1', '8', 100), '2': draft('2', '9', 200), '3': draft('3', '9', 300)}
        builds = dict.fromkeys(pool, '7')
        clocks = {'1': dict(parsedDateTime=150, statsDateTime=199, fetchedAt='2026-12-17T00:00:00Z')}
        def review():
            return diagnose(pool, '9', ['2', '3'], clocks, builds, [dict(build='7', startUs=1)], 8)
        self.assertEqual(review()['verified'], 6)
        clocks['1']['statsDateTime'] = 200
        self.assertEqual(review()['gapCounts'], {'no_lead_in_window': 6})
        clocks.clear()
        self.assertEqual(review()['gapCounts'], {'clock_only': 6})
        builds.pop('1')
        self.assertEqual(review()['gapCounts'], {'build_unverified': 6})
        builds['1'] = '8'
        self.assertEqual(review()['gapCounts'], {'no_lead_in_window': 6})
        builds['1'] = '7'
        pool['1'] = draft('1', '8', 160)
        self.assertEqual(review()['gapCounts'], {'no_lead_in_window': 6})
        pool['1']['isPro'] = False
        with self.assertRaisesRegex(ValueError, 'professional draft'):
            review()

    def test_pinned_cross_event_screen_is_not_admission(self):
        r = read_pinned(EVIDENCE / 's3-04-h3-ti-cross-6902-6903.json', REPORT_SHA)
        archive = read_pinned(EVIDENCE / 's3-04-h3-ti-clock-screen.json', ARCHIVE_SHA)
        self.assertEqual(r['inputs']['archive'], ARCHIVE_SHA)
        self.assertEqual(r['verifiedCommon'], archive['verifiedCommon'])
        self.assertEqual(r['remainingMaps'], 4)
        self.assertEqual(len(set(r['openDota']['controlMapIds'])), 48)
        self.assertEqual(r['openDota']['externalDrafts'], 0)
        self.assertFalse(r['stratz']['independentCoverage'])
        self.assertEqual(r['historyPoolSize'], 69)
        self.assertEqual(r['series'].keys(), TARGETS.keys())
        for sid, v in r['series'].items():
            self.assertEqual(v['mapIds'], archive['series'][sid]['mapIds'])
            self.assertEqual(v['verified'] + len(v['gaps']), 3 * len(v['mapIds']))
            self.assertGreater(v['gapCounts']['no_lead_in_window'], 0)
            self.assertEqual(v['status'], 'needs_metadata')
        self.assertEqual(sum(v['verified'] for v in r['series'].values()), 11)
        self.assertEqual([g['needsClockOnly'] for g in r['series']['1130974']['gaps']
                          if g['needsClockOnly']], [['8948155771']] * 3)
        self.assertFalse(any(r[k] for k in ('trainingPerformed', 'targetOutcomesIncluded', 'independentEvaluation',
                                            'scoringPerformed', 'calibrationMapsAdded', 'deployable', 'replayReviewIds')))
        for field in ('radiantWin', 'teamAWon', 'accountId', 'rawBody', 'playerId'):
            self.assertNotIn(field, json.dumps(r))
