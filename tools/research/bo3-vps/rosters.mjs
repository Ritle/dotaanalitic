import {createHash} from 'node:crypto';
import {sql} from '../../../packages/db/dist/index.js';
import {RostersCacheDataSchema} from '../../../packages/contracts/dist/index.js';

const sha=text=>createHash('sha256').update(text).digest('hex');
function validated(stage,raw) {
  const snapshot=RostersCacheDataSchema.parse(raw);
  const teams=snapshot.data.map(t=>t.providerTeamId);
  const players=snapshot.data.flatMap(t=>t.players.map(p=>p.providerPlayerId));
  if(snapshot.source.endpoint!=='/tournaments/'+stage+'/rosters' ||
    new Set(teams).size!==teams.length || new Set(players).size!==players.length)throw Error('invalid_roster');
  return snapshot;
}

export async function refreshRoster(db,load) {
  return db.transaction().execute(async tx=>{
    const {rows:[lock]}=await sql`SELECT pg_try_advisory_xact_lock(304091,310) AS held`.execute(tx);
    if(!lock.held)return {status:'busy'};
    const {rows:[next]}=await sql`SELECT q.stage::text AS stage FROM bo3_watch.roster_requests q
      LEFT JOIN LATERAL (SELECT recorded_at,failure FROM bo3_watch.rosters WHERE stage=q.stage
        ORDER BY recorded_at DESC LIMIT 1) r ON true
      WHERE r.recorded_at IS NULL OR r.recorded_at<=now()-
        CASE WHEN r.failure IS NULL THEN interval '6 hours' ELSE interval '15 minutes' END
      ORDER BY q.deadline,q.stage LIMIT 1`.execute(tx);
    if(!next)return {status:'idle'};
    const {stage}=next;
    let snapshot;
    try {
      snapshot=validated(stage,await load(stage));
    } catch(e) {
      const failure=/^source_[a-z_]+$/.test(e.code??'')?e.code:'invalid_roster';
      await sql`INSERT INTO bo3_watch.rosters(stage,failure) VALUES(${stage},${failure})`.execute(tx);
      return {stage,status:'failed',failure};
    }
    const body=JSON.stringify(snapshot);
    await sql`INSERT INTO bo3_watch.rosters(stage,fetched_at,body,digest)
      VALUES(${stage},${snapshot.source.fetchedAt},${body},${sha(body)})`.execute(tx);
    return {stage,status:'received',teams:snapshot.data.length};
  });
}

export async function stageSides(tx,obs,teams,bindings,owners,details) {
  const absent=teams.filter(team=>!bindings.some(b=>b.team===team));
  if(!absent.length)return [];
  const {rows:[receipt]}=await sql`SELECT body,digest,recorded_at,fetched_at,failure FROM bo3_watch.rosters
    WHERE stage=${obs.stage} AND recorded_at<${obs.fetched}
    ORDER BY recorded_at DESC LIMIT 1`.execute(tx);
  const unavailable=reason=>{for(const team of absent)details.push({team,reason});return [];};
  if(!receipt || receipt.failure || obs.fetched-receipt.fetched_at>=21600000)
    return unavailable(receipt?.failure?'source_unavailable':'waiting_roster');
  if(sha(receipt.body)!==receipt.digest)return unavailable('invalid_roster');
  const {source,data}=validated(obs.stage,JSON.parse(receipt.body));
  if(source.fetchedAt!==receipt.fetched_at.toISOString())return unavailable('invalid_roster');
  const {rows:users}=await sql`SELECT id FROM app_users WHERE account_role='owner' AND is_active`.execute(tx);
  if(users.length!==1)return unavailable('owner_required');
  const owner=users[0].id;
  const ids=data.flatMap(t=>t.players.map(p=>p.providerPlayerId));
  const {rows:links}=await sql`WITH current_links AS (
      SELECT DISTINCT ON(external_player_id) id,external_player_id,account_id,player_id,recorded_at
      FROM provider_player_links WHERE owner_user_id=${owner} AND provider='pandascore'
        AND external_player_id=ANY(${ids}::bigint[]) ORDER BY external_player_id,id DESC)
    SELECT l.external_player_id::text AS "providerPlayerId",l.player_id::text AS "playerId",
      l.account_id AS "accountId",l.id::text AS decision,
      (l.recorded_at<${obs.fetched} AND p.created_at<${obs.fetched}) AS usable
    FROM current_links l LEFT JOIN players p ON p.id=l.player_id AND p.opendota_account_id::text=l.account_id`.execute(tx);
  const usable=links.filter(l=>l.usable).map(({usable,...link})=>link);
  const candidates=[];
  for(const team of absent) {
    const row=data.find(t=>t.providerTeamId===team);
    if(row?.players.length!==5) {
      details.push({team,reason:row?'roster_size':'team_missing',size:row?.players.length??0});
      continue;
    }
    const memberIds=row.players.map(p=>p.providerPlayerId);
    const players=usable.filter(l=>memberIds.includes(l.providerPlayerId) && owners.get(l.accountId)===l.playerId)
      .sort((a,b)=>memberIds.indexOf(a.providerPlayerId)-memberIds.indexOf(b.providerPlayerId))
      .map(l=>({...l,identityStatus:'verified'}));
    const missing=memberIds.filter(id=>!players.some(p=>p.providerPlayerId===id));
    if(missing.length) {
      // Operator review only. Never pass suggested accounts back to prepareBo3.
      const review=row.players.map(({providerPlayerId:id,name})=>({
        id,name,anchor:players.find(p=>p.providerPlayerId===id)?.accountId??null,
        blocked:missing.includes(id)&&links.some(l=>l.providerPlayerId===id)
      }));
      details.push({team,reason:'missing_links',missing,review,rosterSha:receipt.digest});
      continue;
    }
    if(new Set(players.map(p=>p.playerId)).size!==5 ||
       usable.some(l=>!memberIds.includes(l.providerPlayerId) && players.some(p=>p.playerId===l.playerId || p.accountId===l.accountId))) {
      details.push({team,reason:'roster_conflict'});
      continue;
    }
    details.push({team,reason:'linked_roster'});
    candidates.push({team,id:null,owner_user_id:owner,recorded_at:receipt.recorded_at,
      binding:{players,usable:true},roster:{stage:obs.stage,team,digest:receipt.digest,source,
        recordedAt:receipt.recorded_at.toISOString(),players}});
  }
  return candidates;
}
