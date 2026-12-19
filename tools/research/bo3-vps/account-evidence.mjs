import assert from 'node:assert/strict';
import {peerLinks} from './status.mjs';

const id=v=>typeof v==='string' && /^[1-9]\d{0,18}$/.test(v);
const steam=v=>id(v)&&BigInt(v)<=4294967295n;
const clean=v=>v?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim().slice(0,100);
const key=v=>v?.normalize('NFKC').trim().toLowerCase();
const micros=s=>BigInt(Date.parse(s))*1000n;

// Only count complete professional maps. Archive and R2 player IDs belong to
// different namespaces. The sole join key across them is the observed Steam32.
export function indexMaps(maps,cutoff) {
  const end=micros(cutoff),seen=new Map(),index=new Map();
  for(const m of maps) {
    if(m.isPro!==true || !id(m.matchId) || ![m.startedAtUs,m.completedAtUs,m.fetchedAtUs,m.labelVerifiedAtUs]
        .every(t=>t!=null && /^\d+$/.test(String(t)) && BigInt(t)<end) ||
        BigInt(m.startedAtUs)>=BigInt(m.completedAtUs))continue;
    const sides=[m.teamA,m.teamB].map(side=>side?.map(p=>p?.accountId));
    if(!sides.every(s=>s?.length===5 && s.every(steam)) || new Set(sides.flat()).size!==10)continue;
    const signature=sides.map(s=>s.slice().sort().join(',')).sort().join('/');
    if(seen.has(m.matchId)) {
      assert.equal(seen.get(m.matchId),signature,'conflicting map slots');
      continue;
    }
    seen.set(m.matchId,signature);
    for(const side of sides)for(const account of side) {
      if(!index.has(account))index.set(account,[]);
      index.get(account).push({match:m.matchId,side});
    }
  }
  return {index,count:seen.size};
}

export function evidence({catalogue,registry=[],past=[],publication,frame,archive,cutoff}) {
  const names=new Map(),conflicts=new Set();
  function add(name,account,source) {
    const k=key(name);
    if(!k || !steam(account))return;
    if(!names.has(k))names.set(k,new Map());
    const rows=names.get(k);
    if(!rows.has(account))rows.set(account,new Set());
    rows.get(account).add(source);
  }
  assert(Date.parse(catalogue.publishedAt)<Date.parse(cutoff));
  for(const {accountId,observations} of catalogue.data.players)for(const o of observations) {
    if(!(Date.parse(o.recordedAt)<Date.parse(cutoff)))continue;
    if(o.identityStatus==='conflict')conflicts.add(accountId);
    if(o.identityStatus!=='verified')continue;
    add(o.nickname,accountId,'каталог');
    for(const alias of o.aliases)if(key(alias)!==key(o.nickname))add(alias,accountId,'прежний ник');
  }
  for(const p of registry)if(steam(p.account_id) &&
    p.steamid===String(76561197960265728n+BigInt(p.account_id)))add(p.name,p.account_id,'OpenDota');
  for(const p of past)add(p.name,p.account,'протокол EPL');
  assert(Date.parse(frame.frozenAt)<Date.parse(cutoff));
  const {index,count}=indexMaps([...frame.history,...archive],cutoff);
  const peer=Date.parse(publication?.publishedAt)<Date.parse(cutoff)?publication:null;
  return {names,conflicts,peer,index,count,owners:frame.owners,past};
}

export function reviewPlayers({missing,review},source) {
  assert(Array.isArray(review)&&review.length===5&&new Set(review.map(r=>r.id)).size===5);
  assert(missing.length>0&&new Set(missing).size===missing.length&&missing.every(i=>review.some(r=>r.id===i)));
  assert(review.every(r=>id(r.id)&&typeof r.blocked==='boolean'&&(r.name===null||typeof r.name==='string')&&
    (missing.includes(r.id)?r.anchor===null:steam(r.anchor)&&source.owners.has(r.anchor)&&!r.blocked)));
  const anchors=review.filter(r=>r.anchor).map(r=>r.anchor);
  const peers=peerLinks(missing,source.peer);
  const rows=review.filter(r=>!r.anchor).map(r=>{
    const candidates=new Map(source.names.get(key(r.name)));
    // Preserve punctuation and script. Only consider whitespace variants among
    // accounts actually seen in the audited tournament slots.
    const compact=key(r.name)?.replace(/\s+/gu,'');
    for(const slot of source.past)if(compact && compact===key(slot.name)?.replace(/\s+/gu,'') &&
        key(slot.name)!==key(r.name))
      candidates.set(slot.account,new Set([...(candidates.get(slot.account)??[]),'протокол EPL, различие в пробелах']));
    const peer=peers.find(p=>p.id===r.id);
    if(peer)candidates.set(peer.account,new Set([...(candidates.get(peer.account)??[]),'ПК2']));
    return {id:r.id,name:clean(r.name),blocked:r.blocked,candidates:[...candidates].map(([account,sources])=>{
      const maps=source.index.get(account)??[];
      const together=maps.filter(m=>anchors.some(a=>m.side.includes(a)));
      const previous=source.past.filter(p=>p.account===account).map(p=>({team:p.team,refs:p.refs}));
      return {account,sources:[...sources],r2:source.owners.has(account),maps:maps.length,previous,
        together:anchors.length?together.length:null,example:together[0]?.match??maps[0]?.match??null};
    })};
  });
  const owner=a=>source.owners.get(a)??'steam:'+a;
  const occupied=anchors.map(owner);
  for(const row of rows) {
    const conflict=row.blocked || new Set(occupied).size!==occupied.length ||
      row.candidates.some(c=>source.conflicts.has(c.account)||occupied.includes(owner(c.account))||
        rows.some(other=>other!==row&&other.candidates.some(x=>owner(x.account)===owner(c.account))));
    row.status=conflict?'conflict':row.candidates.length>1?'ambiguous':row.candidates.length?'review':'unknown';
  }
  return rows;
}

export function checkStage(teams,owners) {
  const slots=new Map();
  for(const team of teams) {
    const add=(account,row)=>{
      const key=team.stage+'/'+(owners.get(account)??'steam:'+account);
      if(!slots.has(key))slots.set(key,new Set());
      slots.get(key).add(row);
    };
    for(const account of team.anchors)add(account,team);
    for(const row of team.players)for(const c of row.candidates)add(c.account,row);
  }
  for(const matches of slots.values())if(matches.size>1)
    for(const row of matches)if(row.candidates)row.status='conflict';
}

// Keep unassigned fifth slots separate from candidate identities. A stand-in
// or a different registration can explain a mismatch even with four matches.
export function pastLineups(players,anchors,past) {
  const known=new Set([...anchors,...players.filter(p=>p.status==='review').map(p=>p.candidates[0].account)]);
  const groups=new Map();
  for(const {team,account,refs} of past)for(const ref of refs) {
    const key=team+'/'+ref;
    if(!groups.has(key))groups.set(key,{team,ref,accounts:new Set()});
    groups.get(key).accounts.add(account);
  }
  const result=[];
  for(const {team,ref,accounts} of groups.values()) {
    if(accounts.size!==5)continue;
    const other=[...accounts].filter(a=>!known.has(a));
    if(other.length<=1)result.push({team,ref,overlap:5-other.length,unassigned:other[0]??null});
  }
  return result;
}
