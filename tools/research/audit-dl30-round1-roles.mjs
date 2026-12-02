import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const requireWeb = createRequire(new URL('../../apps/web/package.json', import.meta.url));
const { chromium, expect } = requireWeb('@playwright/test');
const [scheduleFile, inventoryFile, origin, output, referenceFile] = process.argv.slice(2);
assert(scheduleFile && inventoryFile && output && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
const json = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
assert(process.env.AUDIT_OWNER_PASSWORD, 'Set AUDIT_OWNER_PASSWORD for the restored owner');
const inventory = await json(inventoryFile);
const snapshots = await json(scheduleFile);
const snapshotsById = new Map();
for (const snapshot of snapshots) {
  assert(Date.parse(snapshot.source.fetchedAt) <= Date.parse(inventory.capturedAt));
  for (const match of snapshot.data) {
    if (match.tournament.providerTournamentId !== '22545' || match.eventSeries?.providerEventSeriesId !== '11243' ||
        !match.name?.startsWith('Round 1:')) continue;
    assert.equal(match.opponents.length, 2);
    const previous = snapshotsById.get(match.providerMatchId);
    if (previous) assert.deepEqual(previous, match);
    snapshotsById.set(match.providerMatchId, match);
  }
}
assert.equal(snapshotsById.size, 12);
assert.equal(new Set([...snapshotsById.values()].flatMap(m => m.opponents.map(t => t.providerTeamId))).size, 24);
const browser = await chromium.launch({channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge'});
try {
  const context = await browser.newContext({baseURL: origin});
  const response = await context.request.post('/api/v1/auth/login', {headers:{Origin:origin},
    data:{login:'test-owner', password:process.env.AUDIT_OWNER_PASSWORD}});
  assert.equal(response.status(), 200);
  const {csrfToken} = await response.json();
  const api = async path => {
    let res = await context.request.get('/api/v1/' + path);
    const retrySeconds=Number(res.headers()['retry-after']);
    if(res.status()===429 && retrySeconds>0 && retrySeconds<=60){
      await new Promise(resolve=>setTimeout(resolve,retrySeconds*1000+100));
      res=await context.request.get('/api/v1/' + path);
    }
    assert.equal(res.status(), 200, path + ' HTTP ' + res.status());
    return res.json();
  };
  // The SQL schedule cache stamps responses with the DB clock. Replay the archived
  // schedule at capture time; the catalogue, bindings, roles and UI are real.
  assert.equal(snapshots.length, 1);
  const schedule = await api('upcoming');
  const page = await context.newPage();
  const writes = [];
  const templateReads = new Map();
  page.on('response', res => {
    const found = /^\/api\/v1\/teams\/(\d+)\/lineup-template$/.exec(new URL(res.url()).pathname);
    if (found && res.request().method()==='GET') templateReads.set(found[1],res);
  });
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.pathname === '/api/v1/upcoming' && !url.search)
      return route.fulfill({json:{...schedule,computedAt:inventory.capturedAt,snapshot:snapshots[0]}});
    if (route.request().method() === 'GET') return route.continue();
    if (route.request().method() === 'POST' && /\/catalogue\/prepare$/.test(new URL(route.request().url()).pathname)) {
      if (route.request().postDataJSON()?.externalSearch === false) return route.continue();
    }
    if (referenceFile && route.request().method()==='POST' &&
        /^\/api\/v1\/upcoming\/tournaments\/22545\/teams\/\d+\/catalogue\/prepare$/.test(url.pathname) &&
        Object.keys(route.request().postDataJSON() ?? {}).length===0) return route.continue();
    writes.push(url.pathname);
    return route.abort();
  });
  await page.clock.setFixedTime(new Date(inventory.capturedAt));
  await page.goto('/upcoming');
  const meetings = [];
  for (const match of snapshotsById.values()) {
    const id = match.providerMatchId;
    assert(Date.parse(inventory.capturedAt) < Date.parse(match.scheduledAt));

    // Locate the schedule row by the same ordered pair shown by the selected snapshot.
    const label = match.opponents.map(t => t.name.trim()).join(' — ');
    const matchRow = page.getByRole('table', {name:'Предстоящие встречи Dota 2'}).getByRole('row')
      .filter({has:page.getByText(label,{exact:true})});
    await expect(matchRow).toHaveCount(1);
    const button = matchRow.getByRole('button', {name:'Выбрать'});
    const catalogueRead = page.waitForResponse(r => new URL(r.url()).pathname === '/api/v1/upcoming/'+id+'/catalogue' && r.request().method() === 'GET');
    await button.click();
    const matchResponse = await catalogueRead;
    assert.equal(matchResponse.status(),200);
    const state = await matchResponse.json();
    assert.equal(state.matchId,id);
    assert(Date.parse(state.rosterFetchedAt) <= Date.parse(inventory.capturedAt));
    assert.deepEqual(state.teams.map(t => t.providerTeamId), match.opponents.map(t => t.providerTeamId));
    const row = {id,scheduledAt:match.scheduledAt,rosterFetchedAt:state.rosterFetchedAt,teams:[]};
    for (const [side, team] of state.teams.entries()) {
      const slot = side === 0 ? 'A' : 'B';
      const binding = team.binding;
      assert(binding?.usable, id+' missing usable binding '+slot);
      assert.equal(binding.providerTeamId, team.providerTeamId);
      assert(Date.parse(binding.recordedAt) <= Date.parse(inventory.capturedAt));
      assert.equal(binding.players.length,5);
      await expect.poll(()=>templateReads.has(binding.teamId)).toBe(true);
      const templateResponse=templateReads.get(binding.teamId);
      assert.equal(templateResponse.status(),200);
      const template = (await templateResponse.json()).current;
      const confirmed = await context.request.post('/api/v1/upcoming/tournaments/22545/teams/'+team.providerTeamId+'/catalogue/prepare',
        {headers:{Origin:origin,'x-csrf-token':csrfToken},data:referenceFile?{}:{externalSearch:false}});
      assert.equal(confirmed.status(),200);
      const prepared=await confirmed.json();
      assert.equal(prepared.status,'ready');
      assert.equal(prepared.providerTeamId,team.providerTeamId);
      assert.equal(prepared.binding.teamId,binding.teamId);
      assert.deepEqual(prepared.binding.players,binding.players);
      assert.equal(prepared.rosterSha256,state.rosterSha256);
      assert.deepEqual(prepared.confirmedRoles,template.lineup);
      assert.equal(template.teamId,binding.teamId);
      assert(Date.parse(template.confirmedAt) <= Date.parse(inventory.capturedAt));
      assert.deepEqual(template.lineup.map(p=>p.rolePos).sort(),[1,2,3,4,5]);
      assert.equal(new Set(template.lineup.map(p=>p.playerId)).size,5);
      const article=page.getByRole('article',{name:'Выбранный состав '+slot,exact:true});
      const players=[];
      for (const member of binding.players) {
        assert.match(member.accountId,/^[1-9]\d*$/);
        assert.equal(member.identityStatus,'verified');
        const expected = template.lineup.find(p=>p.playerId===member.playerId);
        assert(expected, id+' player missing from owner template');
        const card=referenceFile?article.locator('[data-player-id="'+member.playerId+'"]'):
          article.locator('[data-player-card]').filter({has:page.getByText(member.name,{exact:true})});
        await expect(card).toHaveCount(1);
        await expect(card.locator('strong')).toHaveText(member.name);
        await expect(card).toHaveAttribute('data-review-role', String(expected.rolePos));
        await expect(card.locator('select')).toHaveValue(String(expected.rolePos));
        players.push({accountId:member.accountId,playerId:member.playerId,rolePos:expected.rolePos});
      }
      row.teams.push({providerTeamId:team.providerTeamId,teamId:binding.teamId,name:team.name,
        bindingAt:binding.recordedAt,confirmedAt:template.confirmedAt,players:players.sort((a,b)=>a.rolePos-b.rolePos)});
    }
    assert.equal(new Set(row.teams.flatMap(t=>t.players.map(p=>p.accountId))).size,10);
    meetings.push(row);
    console.log(id+' '+row.teams.map(t=>t.name).join(' — ')+' OK');
  }
  let tournamentRoles;
  if (referenceFile) {
    const reference=await json(referenceFile);
    assert.equal(reference.snapshotAt,inventory.capturedAt);
    assert.deepEqual(meetings,reference.meetings,'integration differs from the accepted report');
    const tournamentSnapshot=await api('upcoming/tournaments/22545');
    assert.equal(tournamentSnapshot.status,'stale');
    await page.goto('/tournament-rosters/22545');
    await expect(page.getByRole('status').filter({hasText:'Пятёрки готовы 24 из 24'})).toHaveText(/требуют подтверждения 0$/,{timeout:60_000});
    const rows=page.locator('[data-role-player-id]');
    await expect(rows).toHaveCount(120);
    const displayed=await rows.evaluateAll(items=>Object.fromEntries(items.map(item=>[
      item.getAttribute('data-role-player-id'), Number(item.getAttribute('data-role-pos'))
    ])));
    const expected=Object.fromEntries(meetings.flatMap(m=>m.teams.flatMap(t=>t.players.map(p=>[p.playerId,p.rolePos]))));
    assert.equal(Object.keys(expected).length,120);
    assert.deepEqual(displayed,expected);
    assert.deepEqual(writes,[],'unexpected browser mutation or source refresh');
    tournamentRoles={teams:24,players:120,cachedStatus:tournamentSnapshot.status};
  }
  assert.deepEqual(writes.filter(p=>!p.endsWith('/refresh')),[], 'unexpected browser mutation');
  await writeFile(output,JSON.stringify({format:referenceFile?'pc1-dl30-integration-roles-v1':'pc1-dl30-round1-ui-roles-v1',
    snapshotAt:inventory.capturedAt,tournamentId:'22545',mode:'restored_snapshot_replay',
    blockedRequests:[...new Set(writes)],...tournamentRoles&&{tournamentRoles},meetings},null,2)+'\n',{flag:'wx'});
  await context.request.post('/api/v1/auth/logout',{headers:{Origin:origin,'x-csrf-token':csrfToken},data:{}});
} finally { await browser.close(); }
