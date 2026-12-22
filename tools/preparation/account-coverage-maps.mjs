import {createHash} from 'node:crypto';
import {CatalogIdSchema,MapSteam32Schema,TournamentReviewListSchema} from '../../packages/contracts/dist/index.js';
import {localProSlots} from './account-coverage-search.mjs';

export const teamLabel=name=>name?.normalize('NFKC').trim().toLowerCase().replace(/[ _-]+/g,' ');
const distinct=items=>new Set(items).size;
const pair=row=>Array.isArray(row)&&row.length===2;

export function reviewLists(rows,maps,now){
  if(!Array.isArray(maps))throw Error('invalid_review_snapshot');
  const stages=new Set(rows.map(r=>r.stage)),lists=new Map(),reviewed=new Set(),sources=[];
  for(const {stage,league_id,checked,digest,body} of maps){
    if(!stages.has(stage))continue;
    if(lists.has(stage)||typeof body!=='string'||typeof checked!=='string'||
      createHash('sha256').update(body).digest('hex')!==digest)
      throw Error('invalid_review_snapshot');
    const raw=JSON.parse(body);
    const list=TournamentReviewListSchema.parse({tournamentId:stage,...raw});
    if(list.tournamentId!==stage||(list.grid&&raw.tournamentId!==stage)||
      list.leagueId!==league_id||list.checkedAt!==new Date(checked).toISOString()||
      !(Date.parse(checked)<=Date.parse(now)))throw Error('invalid_review_source');
    lists.set(stage,list.maps);
    for(const map of list.maps)reviewed.add(map.mapId);
    sources.push({checkedAt:list.checkedAt,sha256:digest,maps:list.maps.length,provider:list.grid?'valve':'opendota'});
  }
  return {lists,reviewed,sources};
}

// The same league may feed multiple stages. A label hit is not a verified
// organization, a stage assignment or authorization to bind the account.
function placement(row,account,maps){
  const {stage,team,teamName}=row;
  const key=teamLabel(teamName),teams=new Set(),hits=[],other=[];
  let partial=false;
  for(const {mapId,sides} of maps??[]){
    for(const side of sides){
      const same=key&&teamLabel(side.name)===key;
      if(same){
        teams.add(side.externalTeamId);
        if(!side.players)partial=true;
      }
      if(side.players?.some(p=>p.accountId===account))(same?hits:other).push(mapId);
    }
  }
  const status=!maps?.length?'noMaps':teams.size>1?'ambiguousTeam':hits.length?'sameLabel':
    other.length?'otherLabel':!teams.size?'noTeam':partial?'partial':'absent';
  return {stage,team,status,hits,other};
}

function indexHistory(archive,local,accounts,now){
  if(archive?.format!=='descriptive-pro-slots-v1'||typeof archive.checkedAt!=='string'||
    !(Date.parse(archive.checkedAt)<=Date.parse(now))||
    !Array.isArray(archive.maps)||!archive.maps.every(pair))throw Error('invalid_pro_archive');
  const seen=new Set(),index=new Map([...accounts].map(id=>[id,new Map()]));
  const add=(map,slot,account,source)=>{
    if(!Number.isInteger(slot)||!(slot>=0&&slot<=4||slot>=128&&slot<=132))throw Error('invalid_pro_slot');
    const history=index.get(account);
    if(!history)return;
    const entry=history.get(map)??{slot};
    if(entry.slot!==slot||entry[source])throw Error('conflicting_pro_slot');
    entry[source]=true;
    history.set(map,entry);
  };
  const occupied=new Map();
  for(const [map,slots] of archive.maps){
    CatalogIdSchema.parse(map);
    if(seen.has(map)||!Array.isArray(slots)||!slots.length||!slots.every(pair)||distinct(slots.map(s=>s[0]))!==slots.length||
      distinct(slots.map(s=>s[1]))!==slots.length)throw Error('invalid_pro_map');
    seen.add(map);
    for(const [slot,account] of slots){
      add(map,slot,MapSteam32Schema.parse(account),'archive');
      occupied.set(map+':'+slot,account);
    }
  }
  for(const {map,slot,account} of local){
    const previous=occupied.get(map+':'+slot);
    if(previous&&previous!==account)throw Error('conflicting_pro_slot');
    add(map,slot,account,'local');
    occupied.set(map+':'+slot,account);
  }
  return index;
}

export function mapEvidence(rows,{missing,claimed,taken},maps,archive,local,now){
  const {lists,reviewed,sources}=reviewLists(rows,maps,now);
  const history=indexHistory(archive,local,new Set([...missing.values()].flatMap(p=>[...p.accounts])),now);
  const details=[];
  for(const [id,{names,accounts}] of missing){
    for(const account of accounts){
      const collision=taken.has(account)||claimed.get(account).size!==1;
      const kind=accounts.size>1||names.size!==1?'ambiguous':collision?'collision':'single';
      const placements=rows.filter(r=>r.players.some(p=>p.id===id&&p.links===0))
        .map(row=>placement(row,account,lists.get(row.stage)));
      const pro=history.get(account);
      details.push({id,account,kind,collision,placements,
        sameLabel:distinct(placements.filter(p=>p.status==='sameLabel').flatMap(p=>p.hits)),
        otherLabel:distinct(placements.flatMap(p=>p.other)),
        localPro:[...pro.values()].filter(p=>p.local).length,
        archivePro:[...pro.values()].filter(p=>p.archive).length,
        pro:pro.size,outsideReviewed:[...pro.keys()].filter(m=>!reviewed.has(m)).length});
    }
  }
  return {details,sources,reviewedMaps:reviewed.size,archiveCheckedAt:archive.checkedAt,archiveMaps:archive.maps.length};
}

export async function readMapEvidence(tx,rows,inventory,maps,archive,now){
  const accounts=[...new Set([...inventory.missing.values()].flatMap(p=>[...p.accounts]))];
  return mapEvidence(rows,inventory,maps,archive,await localProSlots(tx,accounts),now);
}

// Keep names, identifiers and individual map references on the operator's PC.
export function summarizeMapEvidence({details,...metadata}){
  const report={...metadata};
  for(const kind of ['single','ambiguous','collision']){
    const items=details.filter(d=>d.kind===kind);
    const count=f=>items.filter(f).length;
    const placements={};
    for(const {status} of items.flatMap(d=>d.placements))placements[status]=(placements[status]??0)+1;
    report[kind]={players:distinct(items.map(d=>d.id)),candidates:items.length,placements,
      sameLabel:count(d=>d.sameLabel),onlyOtherLabel:count(d=>!d.sameLabel&&d.otherLabel),
      localPro:count(d=>d.localPro),archivePro:count(d=>d.archivePro),anyPro:count(d=>d.pro),
      outsideReviewed:count(d=>d.outsideReviewed),withoutLabelWithPro:count(d=>!d.sameLabel&&d.pro),
      reservedOrShared:count(d=>d.collision)};
  }
  return report;
}
