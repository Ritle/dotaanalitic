"""Package the discovery worker and its imported local Python modules."""
import argparse
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from pack_h3_replay_collection import write_snapshot
from run_h3_replay_queue import digest_file


def pack(output, features_path=Path('.tools/s304-hero-dataset-r1/features.json')):
    import run_h3_discovery as discovery

    root = Path.cwd()
    research = Path('tools/research')
    systemd = research / 'h3-replay-collection-systemd'
    policy = discovery.read_config(systemd / 'discovery.json')
    files = {Path('docs/evidence') / discovery.JOINT_WINDOW, research / 'capture-h3-ewc-clocks.mjs'}
    for module in list(sys.modules.values()):
        source = getattr(module, '__file__', None)
        if source and Path(source).parent == root / research and Path(source).suffix == '.py':
            files.add(Path(source).relative_to(root))
    files.update(research / name for name in (
        'bo3-historical-v2-policy.json', 'player-hero-independent-policy.json',
        'player-hero-dl30-window-proposal.json', 'player-hero-dl30-swiss-proposal.json',
        'player-hero-dl31-main-event-proposal.json'))
    files.update(systemd / name for name in (
        'dota-h3-discovery.service', 'dota-h3-discovery.timer', 'discovery.json',
        'discovery-guard.sql', 'install-discovery.sh'))
    from prepare_h3_late_inputs import bundle_bridge, prepare
    with TemporaryDirectory(dir=output.parent) as tmp:
        kernel = Path(tmp) / 'h3-kernel.mjs'
        kernel.write_bytes(bundle_bridge())
        source = prepare(policy['leagues'], features_path, kernel)
        write_snapshot(output, files, {'tools/research/h3-kernel.mjs': kernel.read_bytes(),
                                       'tools/research/h3-late-inputs.json': discovery.canonical(source)})
    print(digest_file(output))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--features', type=Path, default=Path('.tools/s304-hero-dataset-r1/features.json'))
    args = parser.parse_args()
    pack(args.output, args.features)
