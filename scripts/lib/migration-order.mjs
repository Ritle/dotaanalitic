import parallelChecksums from '../../tests/golden/parallel-migrations-078-083.sha256.json' with { type: 'json' };

// Input is the lexicographically sorted filename/checksum list used by the runner.
export function verifyMigrationOrder(rows) {
  let previous = '';
  let last = 0;
  for (const {filename, checksum} of rows) {
    const ordinal = Number(filename.slice(0, 3));
    const known = Object.hasOwn(parallelChecksums, filename);
    if (known && checksum !== parallelChecksums[filename]) {
      throw new Error('Historical parallel migration changed: ' + filename);
    }
    const parallel = ordinal === last && known && Object.hasOwn(parallelChecksums, previous);
    if (filename <= previous || (!parallel && ordinal !== last + 1)) {
      throw new Error('Unexpected migration order: ' + filename);
    }
    previous = filename;
    last = ordinal;
  }
}
