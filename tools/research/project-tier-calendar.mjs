// Run on the annual statistics table before sending any provider text to a reviewer.
// Only the three projected fields may leave this function, including on schema errors.
export function projectTierCalendar(sourceText, year) {
  const rows = [];
  const months = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
  const dates = new RegExp('^' + months + ' \\d{1,2}(?:, \\d{4})?(?:\\s*[–—-]\\s*(?:' + months + ' )?\\d{1,2})?, ' + year + '$');
  if (!Number.isInteger(year) || year < 2011 || year > 2100) throw new Error('Invalid calendar year');
  let started = false;
  let complete = false;
  for (const line of sourceText.split(/\r?\n/u)) {
    const cells = line.split('|').map(s => s.trim());
    if (!started) {
      if (cells[0] === '#' && cells[1] === 'Tier' && cells[2] === 'Tournament' &&
          cells[3] === 'Organizer' && cells[4] === 'Date') started = true;
      continue;
    }
    if (cells[0] === '---') continue;
    if (/^Tier [2-4]$/.test(cells[1]) && rows.length && Number(cells[0]) === rows.length + 1) {
      complete = true;
      break;
    }
    if (cells.length !== 11 || cells[1] !== 'Tier 1' || cells[2] !== '' || !dates.test(cells[5]) ||
        !cells[3] || cells[3].length > 150 || !/^\d+$/.test(cells[0])) throw new Error('Unrecognized calendar table');
    const rank = Number(cells[0]);
    if (rank !== rows.length + 1 && rank !== rows.at(-1)?.rank) throw new Error('Incomplete calendar ranks');
    rows.push({rank,tournament:cells[3],dates:cells[5]});
  }
  if (!complete || new Set(rows.map(row=>row.tournament)).size !== rows.length) throw new Error('Incomplete calendar');
  return rows;
}
