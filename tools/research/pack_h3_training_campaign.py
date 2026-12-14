"""Package a campaign policy, archived profile, development inputs and cached locators."""

import argparse
import json
from pathlib import Path

from pack_h3_replay_collection import trace_inputs, write_snapshot
from run_h3_replay_queue import digest_file


def read_campaign(name, archive_root):
    from collect_h3_replay_batch import FROZEN_LOCATORS
    from review_h3_birmingham_build import archived_replay_receipt
    from review_h3_blast6_6694 import verify_locator
    from review_h3_late_pilot_builds import require
    from run_h3_training_campaign import load_campaign, new_progress, select_plan

    context = load_campaign(name)
    league = context['policy']['providerLeagueId']
    FROZEN_LOCATORS.mkdir(exist_ok=True)
    for mid in sorted(context['eligible'] - set(context['locators'])):
        match = context['maps'][mid]
        try:
            raw, url = archived_replay_receipt(match, int(league), archive_root=archive_root)
        except ValueError as error:
            if str(error) != f'Missing pinned map receipt: {mid}':
                raise
            continue
        require(verify_locator(match, json.loads(raw), league=league) == url, 'Archived locator differs')
        path = FROZEN_LOCATORS / f'opendota-{mid}.json'
        with path.open('xb') as out:
            out.write(raw)
        context['locators'][mid] = match['receiptSha256']
    plan, status = select_plan(context, new_progress(context), context['builds'], context['clocks'])
    return plan, status, context['policySha256'], set(context['locators'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--campaign', required=True)
    parser.add_argument('--archive-root', required=True, type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    (plan, status, policy_sha, locators), files = trace_inputs(lambda: read_campaign(args.campaign, args.archive_root))
    files.add(Path('tools/research/run_h3_replay_queue.py'))
    write_snapshot(args.output, files)
    print(json.dumps(dict(archiveSha256=digest_file(args.output), policySha256=policy_sha, files=len(files),
                          frozenLocators=len(locators), status=status, firstPlan=plan)))
