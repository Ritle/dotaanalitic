"""Package the discovery worker and its imported local Python modules."""
import argparse
from pathlib import Path
import sys

from pack_h3_replay_collection import write_snapshot
from run_h3_replay_queue import digest_file


def pack(output):
    import run_h3_discovery as discovery

    root = Path.cwd()
    research = Path('tools/research')
    systemd = research / 'h3-replay-collection-systemd'
    discovery.read_config(systemd / 'discovery.json')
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
    write_snapshot(output, files)
    print(digest_file(output))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    pack(parser.parse_args().output)
