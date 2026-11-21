// Invented, already normalized observations for an offline assessment rehearsal.
export function syntheticJournal() {
  const fives = { a: ['1','2','3','4','5'], b: ['6','7','8','9','10'] };
  const substitute = { ...fives, a: ['1','2','3','4','11'] };
  const inventory = Array.from({ length: 10 }, (_, i) => ({
    seriesId: String(i + 1), editionId: i < 4 ? '101' : '102', teamA: '10', teamB: '20',
    status: i === 8 ? 'cancelled' : 'played', bestOf: i === 9 ? 5 : 3
  }));
  const results = inventory.slice(0,8).map((r, i) => ({
    seriesId: r.seriesId, actualStartUs: String(1010 + i),
    verifiedWinnerId: i === 7 ? null : i % 2 ? '20' : '10',
    firstFives: i === 1 ? substitute : i === 3 ? null : fives,
    laterChange: i === 2 ? 'changed' : 'same'
  }));
  const issued = (id, series, us, difference, lineup = fives) => ({
    id, seriesId: series.seriesId, editionId: series.editionId, teamA: series.teamA, teamB: series.teamB,
    committedUs: us, scheduledUs: '1018', cutoffUs: '990', eloDifference: difference,
    direct: difference === null ? null : 1 / (1 + 10 ** (-difference / 400)), fives: lineup
  });
  return { format: 'synthetic-direct-bo3-journal-v1', inventoryComplete: true, inventory, results,
    journal: [
      issued('9007199254740993', inventory[0], '1000', -80, substitute),
      issued('9007199254740992', inventory[0], '1000', 80),
      issued('12', inventory[1], '1000', -40), issued('13', inventory[1], '1001', -120, substitute),
      issued('14', inventory[2], '1000', 0), issued('15', inventory[3], '1002', 60),
      issued('16', inventory[4], '1014', 30), issued('17', inventory[5], '1000', null),
      issued('18', inventory[7], '1000', -55)
    ] };
}
