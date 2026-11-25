"""Replay the three registered Wallachia 9 series and count fully verified series by window."""
import argparse
import json
from pathlib import Path

from review_h3_birmingham_evening import registered_batch
from review_h3_late_pilot_builds import require

EVENING = ('docs/evidence/s3-04-h3-birmingham-evening.json',
           '26d1681ce1e4b3c9e0a47e1474afd8e67b35202d341c0d55141935764ca02686')
RECEIPTS = ('.tools/h3-w3-receipts.json','8234fc3ee616a4359881848105c71bea6541cb4667951a697537f57ab1dd9335')
SERIES = ('["opendota","1144646"]', '["opendota","1144979"]', '["opendota","1145136"]')
REPORT = Path('docs/evidence/s3-04-h3-wallachia-three-series.json')


def development_shortfalls(windows, floors):
    fields = {'train':'trainMaps', 'validation':'validationMaps', 'calibration':'calibrationMaps',
              'development_test':'developmentTestMaps'}
    remaining = {}
    for window, field in fields.items():
        counts = windows[window]['bracketAfter']
        remaining[window] = dict(requiredMaps=floors[field], verifiedMaps=counts['maps'],
                                 missingMaps=max(0,floors[field]-counts['maps']))
    late = windows['development_test']['bracketAfter']['wholeSeries']
    remaining['development_test'].update(requiredSeries=floors['developmentTestSeries'], verifiedSeries=late,
                                        missingSeries=max(0,floors['developmentTestSeries']-late))
    return remaining


def run():
    report, sources, _, _ = registered_batch('20279', 'development_test', '6934', SERIES, RECEIPTS,
                                             'h3-wallachia-three-series-v1', prior_reports=[EVENING])
    report['developmentShortfalls'] = development_shortfalls(report['windows'], sources['floors']['sampleFloors'])
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=('write','verify'))
    mode = parser.parse_args().mode
    result = run()
    if mode == 'write':
        with REPORT.open('x', encoding='utf8', newline='\n') as out:
            out.write(json.dumps(result, indent=2, allow_nan=False)+'\n')
    else:
        require(result == json.loads(REPORT.read_bytes()), 'Published Wallachia report differs')
    print(json.dumps(result['developmentShortfalls']))
