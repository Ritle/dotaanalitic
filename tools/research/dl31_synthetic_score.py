"""Replay the frozen numerical consumer in a separate process with DL31's edition window."""
import hashlib
import json
import sys
from datetime import timedelta
from pathlib import Path

import conditional_future_evaluate as evaluator


def rehearse(bundle, artifact, clocks=None):
    root = Path(__file__).parent
    proposal_bytes = (root / 'player-hero-dl31-main-event-proposal.json').read_bytes()
    evaluator.require(hashlib.sha256(proposal_bytes).hexdigest() ==
                      '2c8396b88d30d00b3f60d75d8c870e372aa2428502d0f87bfee02ca2eb767ec4', 'dl31_proposal_changed')
    proposal = json.loads(proposal_bytes)
    parent = (root / 'player-hero-conditional-future-policy.json').read_bytes()
    evaluator.require(hashlib.sha256(parent).hexdigest() == proposal['parent']['sha256'], 'dl31_parent_changed')
    evaluator.require(all(bundle[k]['syntheticOnly'] is True for k in ('cohort', 'features', 'labels')),
                      'synthetic_bundle_required')
    window = proposal['window']
    start = evaluator.timestamp(window['fromInclusive'])
    end = evaluator.timestamp(window['untilExclusive'])
    evaluator.require(bundle['cohort']['window'] == {'fromAt': window['fromInclusive'], 'until': window['untilExclusive']}
                      and [s['editionKey'] for s in bundle['cohort']['scope']] == [proposal['scope']['edition']],
                      'dl31_scope_required')
    # Keep the frozen consumer's original policy for all other evaluations.
    edition_policy = json.loads(parent)
    edition_policy['evaluation']['durationDays'] = (end - start).days
    schedule = {'registeredAt': (start - timedelta(days=1)).isoformat(timespec='milliseconds').replace('+00:00', 'Z'),
                'from': window['fromInclusive'], 'until': window['untilExclusive'],
                'assessmentAt': window['assessmentAt'], 'assessedAt': window['assessmentAt']}
    if clocks is not None:
        evaluator.require(isinstance(clocks, dict) and set(clocks) == {'registeredAt', 'assessedAt'}, 'dl31_run_clocks_required')
        schedule.update(clocks)
    original_policy = evaluator.POLICY
    try:
        evaluator.POLICY = edition_policy
        report = evaluator.evaluate({'bundle': bundle, 'artifact': artifact, 'schedule': schedule})
    finally:
        evaluator.POLICY = original_policy
    return {'simulatedSchedule': schedule, 'report': report}


if __name__ == '__main__':
    data = json.load(sys.stdin)
    print(json.dumps(rehearse(data['bundle'], data['artifact'], data.get('clocks')), allow_nan=False, separators=(',', ':')))
