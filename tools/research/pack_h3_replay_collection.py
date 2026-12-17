"""Package the frozen inputs of an approved collection plan for the private registry."""

import argparse
import gzip
import json
from pathlib import Path
import sys
import tarfile

from run_h3_replay_queue import digest_file, require


def trace_inputs(read_inputs):
    root = Path.cwd()
    files = set()

    def trace(event, args):
        if event != 'open' or not isinstance(args[0], str):
            return
        path = root / Path(args[0])
        if not path.is_relative_to(root) or path.suffix not in {'.json', '.py', '.txt', '.inf', '.vdf'}:
            return
        relative = path.relative_to(root)
        if (relative.parts[:2] in {('tools', 'research'), ('docs', 'evidence')}
                or relative.parts[0] == '.tools' and relative.parts[1].startswith(('h3-', 's3-04-', 's304-'))):
            files.add(relative)

    loaded = set(sys.modules)
    sys.addaudithook(trace)
    result = read_inputs()
    for name in sys.modules.keys() - loaded:
        filename = getattr(sys.modules[name], '__file__', None)
        if filename:
            path = Path(filename)
            if path.is_relative_to(root / 'tools' / 'research') and path.suffix == '.py':
                files.add(path.relative_to(root))
    from collect_h3_replay_batch import CLOCK_SCRIPT

    files.update(Path(name) for name in (
        CLOCK_SCRIPT, 'tools/research/collect_h3_replay_batch.py',
        '.tools/h3-stratz-pilot-patch-receipts-r1.json',
    ))
    return result, files


def prepare_archive(series, after):
    def read_inputs():
        from collect_h3_replay_batch import digest, prepare

        plan, *_ = prepare(series, after)
        return plan, digest(plan)

    (plan, checksum), files = trace_inputs(read_inputs)
    return plan, checksum, files


def write_snapshot(output, files, generated=None):
    root = Path.cwd().resolve()
    require(all(path.is_file() and (root / path).resolve() == root / path for path in files),
            'Source file missing or redirected')
    with output.open('xb') as raw, gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0, compresslevel=2) as compressed:
        with tarfile.open(fileobj=compressed, mode='w') as archive:
            for path in sorted(files):
                entry = tarfile.TarInfo(path.as_posix())
                entry.size = path.stat().st_size
                entry.mode = 0o644
                with path.open('rb') as source:
                    archive.addfile(entry, source)
            for name, data in sorted((generated or {}).items()):
                from io import BytesIO
                require(name in ('tools/research/h3-kernel.mjs', 'tools/research/h3-late-inputs.json'),
                        'Unexpected generated file')
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                entry.mode = 0o644
                archive.addfile(entry, BytesIO(data))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--series', required=True)
    parser.add_argument('--after', required=True)
    parser.add_argument('--plan-sha256', required=True)
    parser.add_argument('--omit-opendota', choices=('none', 'one'), default='none',
                        help='Leave one approved locator absent for a live smoke check.')
    parser.add_argument('--omit-stratz', choices=('none', 'one'), default='none',
                        help='Leave one planned clock receipt absent for a live smoke check.')
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    plan, expected, files = prepare_archive(args.series, args.after)
    require(args.plan_sha256 == expected, 'Packing approval does not match the plan')
    cache = Path('.tools') / f'h3-dreamleague25-{args.series}'
    for mid in plan['headerIds']:
        for name in (f'opendota-{mid}.json', f'{mid}.json'):
            if (cache / name).is_file():
                files.add(cache / name)
    for mid in plan['possibleClockIds']:
        path = cache / f'stratz-{mid}.json'
        if path.is_file():
            files.add(path)
    if args.omit_opendota == 'one':
        mid, = plan['headerIds'][:1]
        files.remove(cache / f'opendota-{mid}.json')
    if args.omit_stratz == 'one':
        mid, = plan['possibleClockIds'][:1]
        files.remove(cache / f'stratz-{mid}.json')

    write_snapshot(args.output, files)
    print(json.dumps({'archiveSha256': digest_file(args.output), 'planSha256': expected, 'files': len(files)}))


if __name__ == '__main__':
    main()
