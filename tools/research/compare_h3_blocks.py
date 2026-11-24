"""Compare frozen development scores on identical maps; probe archived training receipts."""
import argparse
import json
import math
import re
from pathlib import Path

from audit_h3_mid_matchups import HISTORY, PINS_MID, archived_attempts, history_input, micros, raw_receipt
from audit_h3_training_profiles import index
from audit_wallachia_client_stats import read_pinned, require

DIR = Path('docs/evidence')
OUTPUT = DIR / 's3-04-h3-block-comparison.json'
REPORT_SHA = '0c171a8bb7bf88f955053f70df7c5971e760d5d48759ff4009906f6410ebf55f'
LABELS = Path('.tools/s304-hero-dataset-r1/labels.json')
EVALUATIONS = {
    'role-practice': '61e7dc445fa729c89a75c7fe270d26a665dc2f54ac89b333f1149ba32eed4b13',
    'mid-economy': 'b2146f0e842f8166a83c524c39256c378e7cee60bf63675ce7c3a7e94338b58e',
    'core-economy': 'f8ffc670514c47d330898b009e9a80f62b81c3877fe7c31303e642d3380d6cd0',
    'profile': 'bad8504a4cd540eb858e12bcea04886ad548c44e9380ea5d1f414b9c9599c201',
}
COVERAGE_SHA = '3e99815196c5af863180ec0a76cb29295793716ae63fcbdd8aedc5e4aae0a6a5'
TOWER = re.compile(r'npc_dota_(goodguys|badguys)_tower1_(top|mid|bot)')


def objective_fields(raw):
    events = raw.get('objectives') if raw is not None else None
    if not isinstance(events, list):
        return {'logPresent': False, 'timedTier1Tower': False, 'timedRoshan': False}
    timed = [e for e in events if isinstance(e, dict) and type(e.get('time')) is int
             and 0 <= e['time'] <= raw['duration']]
    return {'logPresent': True,
            'timedTier1Tower': any(e.get('type') == 'building_kill' and isinstance(e.get('key'), str)
                                   and TOWER.fullmatch(e['key']) for e in timed),
            'timedRoshan': any(e.get('type') == 'CHAT_MESSAGE_ROSHAN_KILL' for e in timed)}


def probe(train):
    lo, hi = micros(train['from']), micros(train['untilExclusive'])
    history = history_input()
    pool = sorted((r for r in history.values() if lo <= int(r['startedAtUs']) < int(r['completedAtUs']) < hi),
                  key=lambda r: (int(r['startedAtUs']), int(r['matchId'])))
    require(len(pool) >= 32, 'Training history too small for source probe')
    attempts = archived_attempts()
    rows = []
    for i in range(32):
        h = pool[i * (len(pool) - 1) // 31]
        raw = raw_receipt(h['matchId'], h, attempts)
        rows.append({'matchId': h['matchId'], 'receiptSha256': h['receiptSha256'],
                     'receiptAvailable': raw is not None, **objective_fields(raw)})
    return {'pool': len(pool), 'window': [train['from'], train['untilExclusive']],
            'selection': '32 evenly spaced chronological ranks including endpoints, before inspecting logs',
            'counts': {k: sum(r[k] for r in rows) for k in ('receiptAvailable', 'logPresent', 'timedTier1Tower', 'timedRoshan')},
            'rows': rows}


def profile_scores(inputs, order, fit):
    models = fit['models']
    scores = {}
    for variant, name in [('baselineCal', 'H2'), ('augmentedCal', 'H2_with_two_client_features')]:
        model = models[name]
        n = len(model['coefficients'])
        require(model['status'] == model['calibration']['status'] == 'fitted' and model['intercept'] == 0
                and model['featureOrder'] == order[:n], 'Profile model binding differs')
        z = math.fsum(a * b for a, b in zip(inputs[:n], model['coefficients'], strict=True))
        scores[variant] = 1 / (1 + math.exp(-z / model['calibration']['temperature']))
    return scores


def metrics(block, ids):
    scores = [block[i] for i in ids]
    result = {}
    for variant in ('baselineCal', 'augmentedCal'):
        probs = [(r[variant], int(r['won'])) for r in scores]
        require(all(math.isfinite(p) and 0 <= p <= 1 for p, _ in probs), 'Invalid probability')
        n = len(probs)
        clipped = [(min(1-1e-15, max(1e-15, p)), w) for p, w in probs]
        result[variant] = {
            'correct': sum((p >= .5) == w for p, w in probs),
            'logLoss': math.fsum(-math.log(p if w else 1-p) for p, w in clipped) / n,
            'brier': math.fsum((p-w)**2 for p, w in probs) / n,
            'ece': sum(abs(math.fsum(p-w for p, w in probs if min(9, int(p*10)) == b)) for b in range(10))/n}
    return result | {'mapsWithNonzeroExtraInput': sum(r['nonzero'] for r in scores)}


def bind_subset(base, other):
    require(other and other.keys() <= base.keys(), 'Map outside comparison cohort')
    series = {r['seriesKey'] for r in other.values()}
    require({i for i, r in base.items() if r['seriesKey'] in series} == other.keys(), 'Partial common series')
    for i, r in other.items():
        b = base[i]
        require(all(b[k] == r[k] for k in ('seriesKey', 'startedAt', 'teamASide', 'h2Inputs', 'won')) and
                abs(r['baselineCal'] - b['baselineCal']) <= 1e-12, 'Different map, orientation or H2 baseline')


def build(saved_probe=None):
    pins = {}
    def load(path, sha):
        path = Path(path)
        pins[path.as_posix()] = sha
        return read_pinned(path, sha)

    blocks, reports = {}, {}
    labels_sha = None
    for name, sha in EVALUATIONS.items():
        stem = f's3-04-h3-{name}-'
        report = load(DIR / (stem + 'evaluation.json'), sha)
        require(not report['deployable'] and not report['independentTest'], 'Unsupported evaluation scope')
        if labels_sha is None:
            labels_sha = report['labelsSha256']
            source = load(LABELS, labels_sha)
            require(source['basis'] == 'verified_original_professional_map_receipts_canonical_A_B', 'Invalid labels')
            labels = index(source['rows'])
        require(report['labelsSha256'] == labels_sha, 'Different outcomes')
        profile = name == 'profile'
        plan = load(DIR / (stem + ('comparison-plan' if profile else 'plan') + '.json'), report['planSha256'])
        maps = index([r for r in plan['maps'] if r['window'] == 'development_test' and
                      (profile or r['inWholeSeriesComparison'])])
        if profile:
            fit = load(DIR / (stem + 'fit.json'), report['fitSha256'])
            require(fit['planSha256'] == report['planSha256'], 'Profile fit differs')
            train = plan['partitions']['train']
        else:
            pred = load(DIR / (stem + 'predictions.json'), report['predictionSha256'])
            frozen = index(pred['rows'])
            require(frozen.keys() == maps.keys() and pred['fitSha256'] == report['fitSha256'], 'Predictions differ')
        block = {}
        for i, row in maps.items():
            if profile:
                scores = profile_scores(row['inputs'], plan['featureOrder'], fit)
            else:
                require(all(row[k] == frozen[i][k] for k in ('seriesKey', 'startedAt')), 'Prediction binding differs')
                scores = frozen[i]['scores']
            won = labels[i]['teamAWon']
            require(type(won) is bool, 'Missing verified outcome')
            block[i] = {k: row[k] for k in ('seriesKey', 'startedAt', 'teamASide')} | {
                'h2Inputs': row['inputs'][:2], 'nonzero': any(row['inputs'][2:]), 'won': won,
                'baselineCal': scores['baselineCal'], 'augmentedCal': scores['augmentedCal']}
        totals = metrics(block, block)
        require(len(block) == report['counts']['maps'] and len({r['seriesKey'] for r in block.values()}) ==
                report['counts']['series'] and all(abs(v-report['metrics'][variant][k]) < 1e-12
                for variant in ('baselineCal','augmentedCal') for k, v in totals[variant].items()), 'Original metrics differ')
        blocks[name] = block
        reports[name] = {'metrics': totals, 'decision': report['decision'], 'pairedLogLoss': report['pairedDifferences']['logLoss'],
                         'maps': len(block), 'series': report['counts']['series']}
    base = blocks['role-practice']
    for name, block in blocks.items():
        require(name == 'profile' or block.keys() == base.keys(), 'Expected identical late cohorts')
        bind_subset(base, block)
    common = sorted(blocks['profile'], key=int)
    strict = load(DIR / 's3-04-h3-development-coverage.json', COVERAGE_SHA)
    strict_intersection = {p['window']: p['counts']['intersection'] for p in strict['partitions']}
    pins[HISTORY] = PINS_MID[HISTORY]
    return {'format': 'h3-development-block-comparison-v1', 'independentTest': False, 'deployable': False,
            'trainingPerformed': False, 'inputs': pins, 'original': reports,
            'common': {'scope': 'descriptive_wallachia_9', 'maps': len(common),
                       'series': len({base[i]['seriesKey'] for i in common}), 'matchIds': common,
                       'byBlock': {name: metrics(block, common) for name, block in blocks.items()}},
            'strictFullH3Intersection': strict_intersection,
            'trainingObjectiveProbe': probe(train) if saved_probe is None else saved_probe}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['write', 'verify', 'verify-scores'])
    mode = parser.parse_args().mode
    frozen = None if mode == 'write' else read_pinned(OUTPUT, REPORT_SHA)
    report = build(frozen['trainingObjectiveProbe'] if mode == 'verify-scores' else None)
    if mode == 'write':
        with OUTPUT.open('x', encoding='utf8', newline='\n') as out:
            json.dump(report, out, indent=2, allow_nan=False)
            out.write('\n')
    else:
        require(frozen == report, 'Frozen comparison differs')
    print(json.dumps({'common': report['common']['byBlock'], 'probe': report['trainingObjectiveProbe']['counts']}))
