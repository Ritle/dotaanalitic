import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {crc32} from 'node:zlib';
import {createDraftHeroProfileBuilder, DRAFT_HERO_PROFILE_FEATURE_ORDER} from './draft-hero-profiles.mts';
import {createDraftHeroContextFeatureBuilder} from './draft-hero-context-feature.mts';

const previous = 'docs/evidence/s3-04-h3-ewc-patch.json';
const sourceFile = '.tools/h3-ewc-client-values-sources.json';
const reportFile = 'docs/evidence/s3-04-h3-ewc-client-values.json';
const paths = ['scripts/npc/npc_heroes.txt', 'scripts/npc/heroes/npc_dota_hero_alchemist.txt'];
const versions = ['6799', '6852'];
const heroFields = new Set(['HeroID', 'Role', 'AttackRange', 'MovementSpeed']);
const sideFields = ['meanAttackRange', 'meanMoveSpeed', 'control', 'initiation', 'burst', 'durability', 'escape', 'push'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', {flag: 'wx'});

function pinned(path, digest) {
  const bytes = readFileSync(path);
  assert.equal(sha(bytes), digest, path);
  return JSON.parse(bytes);
}

// KeyValues can repeat unrelated keys. Only selected scalar paths must be unique.
export function fields(text, root, include) {
  const tokens = /\s+|\/\/[^\n]*|"(?:\\.|[^"\\])*"|[{}]|[^\s{}"]+/gy;
  const parents = [], result = new Map();
  let key = null, offset = 0, closed = false;
  while (offset < text.length) {
    const token = tokens.exec(text);
    assert.ok(token, 'Malformed token');
    offset = tokens.lastIndex;
    const raw = token[0];
    if (/^\s/.test(raw) || raw.startsWith('//')) continue;
    assert.ok(!closed, 'Trailing content');
    if (raw === '{') {
      assert.notEqual(key, null);
      if (!parents.length) assert.equal(key, root);
      parents.push(key);
      key = null;
    } else if (raw === '}') {
      assert.ok(parents.length && key === null, 'Incomplete block');
      parents.pop();
      closed = !parents.length;
    } else {
      const value = raw.startsWith('"') ? raw.slice(1, -1) : raw;
      if (key === null) key = value;
      else {
        assert.ok(parents.length, 'Missing root block');
        const path = [...parents.slice(1), key];
        if (include(path)) {
          const name = path.join('/');
          assert.ok(!result.has(name), 'Duplicate field ' + name);
          result.set(name, value);
        }
        key = null;
      }
    }
  }
  assert.ok(closed, 'Unclosed root');
  return result;
}

function archivedProfiles(bytes, heroes) {
  const values = fields(bytes.toString('utf8'), 'DOTAHeroes', p => p.length === 2 && heroFields.has(p[1]));
  return heroes.map(hero => {
    const get = key => values.get(hero.name + '/' + key);
    assert.equal(get('HeroID'), String(hero.id), hero.name);
    // All three fields are explicit for every pick. Never substitute a later catalogue value.
    for (const key of ['AttackRange', 'MovementSpeed']) assert.match(get(key) ?? '', /^[1-9]\d*$/);
    assert.ok(get('Role'), 'Missing roles for ' + hero.name);
    return {...hero, roles: get('Role').split(',').map(s => s.trim()).sort(),
      attack_range: Number(get('AttackRange')), move_speed: Number(get('MovementSpeed'))};
  });
}

function run(mode) {
  const audit = pinned(previous, 'b8a69a64fee81ac1b17983123286751fde0ebcffdb154d4f6425aa021ccd0943');
  const indices = pinned('.tools/h3-ewc-patch-sources.json', audit.bundleSha256);
  if (mode === 'capture') {
    const files = {};
    for (const version of versions) {
      files[version] = Object.fromEntries(paths.map(path => {
        const bytes = readFileSync('.tools/ewc-values-' + version + '-' + basename(path));
        assert.deepEqual([crc32(bytes), bytes.length], indices.indices[version].entries[path]);
        return [path, bytes.toString('base64')];
      }));
    }
    save(sourceFile, {format: 'h3-ewc-client-values-sources-v1', files});
    return;
  }
  const expected = mode === 'verify' ? JSON.parse(readFileSync(reportFile)) : null;
  const sourceSha = sha(readFileSync(sourceFile));
  const source = pinned(sourceFile, expected?.sourceSha256 ?? sourceSha);
  assert.equal(source.format, 'h3-ewc-client-values-sources-v1');
  const history = pinned('.tools/s3-04-h3-pair-history.json', audit.historySha256);
  const catalogue = pinned('docs/evidence/s3-04-hero-profile-catalogue-20261123.json', audit.heroCatalogueSha256);
  const drafts = audit.maps.map(({matchId, seriesId}) => {
    const matches = history.maps.filter(m => m.matchId === matchId);
    assert.equal(matches.length, 1);
    const [map] = matches;
    assert.equal(map.seriesId, seriesId);
    assert.equal(map.isPro, true);
    const players = [...map.players].sort((a,b) => a.slot - b.slot);
    assert.deepEqual(players.map(p => p.slot), [0,1,2,3,4,128,129,130,131,132]);
    const ids = players.map(p => p.heroId);
    assert.equal(new Set(ids).size, 10);
    return {matchId, seriesId, cutoffAtUs: map.startedAtUs, radiant: ids.slice(0,5), dire: ids.slice(5)};
  });
  const ids = new Set(drafts.flatMap(m => [...m.radiant, ...m.dire]));
  const heroes = catalogue.heroes.filter(h => ids.has(h.id));
  assert.equal(heroes.length, ids.size);
  const archives = {}, sources = {}, abilityFields = {}, profiles = {};
  const historyFeatures = createDraftHeroContextFeatureBuilder(history);
  for (const version of versions) {
    const bytes = paths.map(path => Buffer.from(source.files[version][path], 'base64'));
    sources[version] = paths.map((path, i) => {
      assert.deepEqual([crc32(bytes[i]), bytes[i].length], indices.indices[version].entries[path]);
      const url = indices.localization[version].url.replace(/resource\/localization\/.*$/, path);
      return {path, url, sha256: sha(bytes[i])};
    });
    const cards = archivedProfiles(bytes[0], heroes);
    profiles[version] = cards.map(h => ({id:h.id, name:h.name, range:h.attack_range, speed:h.move_speed, roles:h.roles}));
    // Use the existing descriptive summary. Its patch and knowledge-time gates stay closed.
    archives[version] = createDraftHeroProfileBuilder({...catalogue, heroes: cards});
    abilityFields[version] = fields(bytes[1].toString('utf8'), 'DOTAAbilities', () => true);
  }
  const old = abilityFields['6799'], current = abilityFields['6852'];
  const abilityChanges = [...new Set([...old.keys(), ...current.keys()])].sort()
    .filter(path => old.get(path) !== current.get(path))
    .map(path => ({path, before: old.get(path) ?? null, after: current.get(path) ?? null}));
  const maps = drafts.map(m => {
    const byBuild = {};
    for (const version of versions) {
      const summary = archives[version]({canonicalPatchId:null, cutoffAtUs:m.cutoffAtUs, teamA:m.radiant, teamB:m.dire});
      assert.equal(summary.features, null);
      const side = team => sideFields.map(field => {
        assert.ok(Number.isFinite(team[field]), field);
        return team[field];
      });
      const radiant = side(summary.teamA), dire = side(summary.teamB);
      byBuild[version] = {radiant, dire, radiantMinusDire:radiant.map((n,i) => Number((n-dire[i]).toFixed(6)))};
    }
    const changedFields = sideFields.filter((_, i) => ['radiant','dire'].some(
      side => byBuild['6799'][side][i] !== byBuild['6852'][side][i]));
    const context = historyFeatures({
      targetMatchId: m.matchId, targetSeriesId: m.seriesId, cutoffAtUs: m.cutoffAtUs,
      teamA: m.radiant, teamB: m.dire, canonicalPatchId: null, availability: 'verified_as_of',
    });
    return {...m, byBuild, changedFields, strictProfileFeatures: null,
      strictHistory: {features: context.features, eligibleMaps: context.eligibleMaps, reasons: context.reasons}};
  });
  const report = {format:'h3-ewc-client-values-v1', scope:audit.scope, sourceSha256:sourceSha,
    patchAuditSha256:sha(readFileSync(previous)), sources, sideFields, deltaOrder:DRAFT_HERO_PROFILE_FEATURE_ORDER,
    profiles, abilityChanges, maps, trainingPerformed:false, deployable:false};
  if (expected) assert.deepEqual(report, expected);
  else save(reportFile, report);
  console.log(JSON.stringify({heroes:ids.size, abilityChanges:abilityChanges.length, maps:maps.map(m => [m.matchId,m.changedFields])}));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  assert.ok(['capture','write','verify'].includes(mode));
  run(mode);
}
