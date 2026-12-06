import {eloLink} from '../../packages/prediction/dist/v1-candidate.js';

// Research protocol only. Inputs are player states from an already verified BO3 replay.
export const candidateId = 'player-history-weighted-elo-bo3-v1';
export const developmentPanel = Object.freeze({
  path: 'docs/evidence/s3-09-bo3-five-replay.json',
  sha256: 'eb9f52bd0c5c5b1567d81fa6c4ec4b9554c40681ebb885ad9ea521ed9016d374',
  scoredByEdition: Object.freeze({'19696': 73, '19785': 14, '19719': 56}),
  played: 144
});

const initialRating = 1500;
const minimumMaps = 5;
const priorMaps = 5;
const positiveId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);

function adjustedMean(players) {
  // Canonical order keeps the sum reproducible when the five input slots are permuted.
  const ordered = players.toSorted((a, b) => BigInt(a.accountId) < BigInt(b.accountId) ? -1 : 1);
  const sum = ordered.reduce((total, {rating, completedMaps}) => {
    const weight = completedMaps / (completedMaps + priorMaps);
    return total + (initialRating + weight * (rating - initialRating));
  }, 0);
  return sum / players.length;
}

export function scoreVerifiedBO3Lineups(teamA, teamB) {
  if (![teamA, teamB].every(team => Array.isArray(team) && team.length === 5)) {
    throw new Error('expected two five-player lineups');
  }
  const players = [...teamA, ...teamB];
  if (!players.every(p => p && positiveId(p.accountId) && positiveId(p.playerId)) ||
      new Set(players.map(p => p.accountId)).size !== 10 || new Set(players.map(p => p.playerId)).size !== 10) {
    throw new Error('expected ten distinct numeric accounts and canonical players');
  }
  if (!players.every(p => Number.isFinite(p.rating) && Number.isSafeInteger(p.completedMaps) && p.completedMaps >= 0)) {
    throw new Error('invalid frozen Elo state');
  }
  if (players.some(p => p.completedMaps < minimumMaps)) return null;
  return eloLink(adjustedMean(teamA) - adjustedMean(teamB));
}
