"""Synthetic tests for the development-only admission boundary."""
from hashlib import sha256
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'research'))
import h3_discovery_admission as admission


class PublishedRevisionTests(unittest.TestCase):
    def test_pari_revision_preserves_prior_and_history_cutoffs(self):
        evidence = Path(__file__).resolve().parents[2] / 'docs' / 'evidence'
        report = json.loads((evidence / 's3-04-h3-pari-late-extension.json').read_bytes())
        prior = json.loads((evidence / 's3-04-h3-wallachia-1145366-late-extension.json').read_bytes())
        self.assertEqual(admission.digest(report), 'da62454d924c07b98116cc93ea66fb9182314625fa7d2917912d7b5bdce691b3')
        self.assertEqual(report['featureOrder'], prior['featureOrder'])
        rows = {r['matchId']: r for r in report['rows']}
        self.assertEqual(len(rows), len(report['rows']))
        self.assertEqual(report['common'], dict(maps=len(rows), wholeSeries=len({r['seriesKey'] for r in rows.values()})))
        for r in prior['rows']:
            self.assertEqual(rows.pop(r['matchId']), r)
        for sid, proof in report['additions'].items():
            group = [rows.pop(mid) for mid in proof['targets']]
            cutoff = min(admission.micros(r['startedAt']) for r in group)
            self.assertEqual({mid for r in group for mid in r['historyIds']}, set(proof['donors']))
            for r in group:
                self.assertEqual(json.loads(r['seriesKey']), ['opendota', sid])
                self.assertEqual(len(r['inputs']), 14)
                self.assertEqual(int(r['featureHistoryCutoffAtUs']), cutoff)
                self.assertTrue(set(r['historyIds']).isdisjoint(proof['targets']))
            for donor in proof['donors'].values():
                self.assertNotEqual(donor['seriesId'], sid)
                self.assertTrue(admission.processed_before(donor, cutoff))
        self.assertFalse(rows)


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.row = dict(series='23', league='8', maps=['10', '11'], teams=[1, 2],
                        seriesType=1, contextStatus='contextVerified')
        self.group = dict(seriesKey='["opendota","23"]', league='8',
                          maps=[dict(matchId=mid) for mid in self.row['maps']])
        self.source = dict(allowed={'23': self.group})

    def test_exact_membership(self):
        def status(**changes):
            return admission.frozen_series(dict(self.row, **changes), self.source)[1]
        self.assertIsNone(status())
        self.assertEqual(status(series='24'), 'outsideFrozenH2')
        for maps in [['10'], ['11', '10'], ['10', '10'], ['10', '11', '12']]:
            self.assertEqual(status(maps=maps), 'membershipMismatch')
        self.assertEqual(status(league='9'), 'membershipMismatch')

    def test_dire_team_a_and_numeric_account_binding(self):
        players = [dict(player_slot=slot, account_id=i+1, hero_id=i+1, name='same')
                   for i, slot in enumerate([0, 1, 2, 3, 4, 128, 129, 130, 131, 132])]
        game = dict(players=players[::-1], leagueid=8, series_type=1, radiant_team_id=2, dire_team_id=1)
        match = dict(matchId='10', seriesId='23', startedAtUs='1000000')
        sides = [sorted((str(i), i) for i in ids) for ids in (range(1, 6), range(6, 11))]
        target = dict(matchId='10', teamASide='dire', startedAt='1970-01-01T00:00:01.000Z',
                      lineupSha256=admission.digest(sides))
        self.assertEqual(admission.bind_target(target, game, match, self.row),
                         [[6, 7, 8, 9, 10], [1, 2, 3, 4, 5]])
        players[0]['account_id'] = 999
        with self.assertRaises(ValueError):
            admission.bind_target(target, game, match, self.row)

    def test_history_strict_at_start_of_series(self):
        clock = dict(parsedDateTime=8, statsDateTime=9)
        donor = dict(matchId='8', seriesId='22', isPro=True, startedAtUs='1000000', completedAtUs='7000000')

        def usable(times=clock, **changes):
            return admission.eligible_donor(dict(donor, **changes), self.row, 10000000, 1000000, times)
        self.assertTrue(usable())
        for field in clock:
            self.assertFalse(usable(dict(clock, **{field: 10})))
        self.assertFalse(usable(seriesId='23'))
        self.assertFalse(usable(matchId='11'))
        self.assertFalse(usable(startedAtUs='999999'))
        self.assertFalse(usable(completedAtUs='10000000'))
        self.assertFalse(usable(isPro=False))

    def test_mirror_finite_and_complete(self):
        common = [dict(matchId='10', h2=[1, 1], profiles=[1]*8)]
        rows = [dict(matchId='10', inputs=[1]*14)]
        mirror = [dict(matchId='10', inputs=[-1]*14)]
        admission.verify_vectors(common, rows, mirror)
        with self.assertRaises(ValueError):
            admission.verify_vectors(common, rows, [])
        for bad in [1, float('nan'), float('inf')]:
            mirror[0]['inputs'][4] = bad
            with self.assertRaises(ValueError):
                admission.verify_vectors(common, rows, mirror)

    def test_rebuild_keeps_versions_and_drops_whole_series(self):
        base = [dict(matchId=str(i+100), seriesKey=str(i % 16), startedAt='t') for i in range(35)]
        additions = [dict(matchId=mid, startedAt='t', seriesKey=self.group['seriesKey'])
                     for mid in self.row['maps']]
        self.source.update(format='h3-late-source-v1', rows=base, featureOrder={}, minimumMaps=50,
                           minimumSeries=25, inputs={'kernel': sha256(b'test').hexdigest()})
        with tempfile.TemporaryDirectory() as d, patch.object(admission, 'prepare_series',
                return_value=(additions, {}, {})), patch.object(admission, 'materialize',
                return_value=additions) as build:
            state = Path(d)
            (state / 'context.json').write_bytes(b'{}')
            (state / 'h3-kernel.mjs').write_bytes(b'test')
            (state / 'h3-late-inputs.json').write_bytes(json.dumps(self.source).encode())

            def run(series):
                queue = dict(series=series)
                admission.publish_revision(state, queue, {}, state)
                return queue['lateDevelopment'], queue['lateDevelopmentSha256']

            report, key = run([dict(self.row)])
            self.assertEqual(report['common'], dict(maps=37, wholeSeries=17))
            self.assertFalse(report['deployable'] or report['trainingPerformed'] or report['independentTestPerformed'])
            self.assertEqual(run([dict(self.row)]), (report, key))
            self.assertEqual(len(list((state / 'late-versions').iterdir())), 1)
            dropped, other = run([])
            self.assertNotEqual(key, other)
            self.assertEqual(dropped['common'], dict(maps=35, wholeSeries=16))
            build.side_effect = ValueError('Feature parity differs')
            self.assertEqual(run([self.row]), (dropped, other))
            self.assertEqual(self.row['lateStatus'], 'needsReview')
            old = state / 'late-versions' / (key + '.json')
            self.assertEqual(sha256(old.read_bytes()).hexdigest(), key)
            (state / 'h3-kernel.mjs').write_bytes(b'different')
            with self.assertRaises(ValueError):
                run([])
