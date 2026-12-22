import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createDatabase,RoleProfileRepository,RosterCatalogueRepository,sql} from '../../packages/db/dist/index.js';
import {readSharedCatalogue,SharedCatalogueSearch} from '../../apps/api/dist/modules/upcoming/shared-catalogue.js';
import {withRegistry} from '../../apps/api/dist/modules/lineup-sync/transport.js';
import {RosterCatalogueService,liveCatalogueProvider} from '../../apps/api/dist/modules/upcoming/catalogue-service.js';
import {coverage,coverageInventory,summarizeCoverage,registryHints,sharedHints} from './account-coverage.mjs';
import {readSearchCache,searchSelection,searchSampleReport,localProAccounts} from './account-coverage-search.mjs';
import {readRecentHistory} from './account-coverage-history.mjs';
import {readMapEvidence,summarizeMapEvidence} from './account-coverage-maps.mjs';
import {mapNameEvidence,summarizeMapNames} from './account-coverage-map-names.mjs';
import {checkPersonas,maxLookups,planFromCache} from './account-coverage-personas.mjs';
import {createProviderRuntime} from '../../packages/ingestion/dist/index.js';

async function localSnapshot(tx,search){
    const players=(await sql`SELECT p.id,p.nickname,ARRAY(
      SELECT alias FROM player_alias_history a WHERE a.player_id=p.id
        AND observed_at<=now() AND (known_at IS NULL OR known_at<=now())
    ) aliases FROM players p WHERE p.created_at<=now()`.execute(tx)).rows;
    const identities=await new RoleProfileRepository(tx).identities(players.map(p=>p.id));
    const verified=new Map(identities.filter(i=>i.identityStatus==='verified').map(i=>[i.playerId,i.accountIds[0]]));
    const profiles=players.filter(p=>verified.has(p.id)).map(p=>({
      account:verified.get(p.id),names:[p.nickname,...p.aliases]
    }));
    const claims=(await sql`WITH owner AS (SELECT id FROM app_users WHERE is_active AND account_role='owner'),
      direct AS (SELECT DISTINCT ON(external_player_id) external_player_id::text AS id,account_id AS account
        FROM provider_player_links pl WHERE owner_user_id=(SELECT id FROM owner)
        ORDER BY external_player_id,pl.id DESC),
      legacy AS (SELECT DISTINCT ON(provider_team_id) binding FROM expected_roster_catalogue_bindings
        WHERE owner_user_id=(SELECT id FROM owner) ORDER BY provider_team_id,revision DESC)
      SELECT * FROM direct UNION SELECT p->>'providerPlayerId',p->>'accountId'
        FROM legacy CROSS JOIN LATERAL jsonb_array_elements(binding->'players') p
        WHERE NOT EXISTS (SELECT FROM direct WHERE id=p->>'providerPlayerId')`.execute(tx)).rows;
    const lookups=search?await cachedSearch(tx,search):undefined;
    const history=search?.recent?await readRecentHistory(tx,search.rows,search.directory,search.shared.data):undefined;
    return {profiles,claims,lookups,history};
}

// Exercise the compiled preparation search without calling prepareTournamentTeam,
// which can save previously verified lineups. No network fallback inside this transaction.
async function cachedSearch(tx,{rows,shared,registry}){
  const service=new RosterCatalogueService(tx,undefined,()=>{throw Error('cache_miss');},
    undefined,new SharedCatalogueSearch(async()=>shared));
  const directory=await service.playerDirectory();
  if(directory.registry.source.payloadSha256!==registry.source.payloadSha256)throw Error('registry_changed');
  const lookups=new Map();
  for(const {players} of rows)for(const p of players){
    if(p.links!==0||!p.name?.trim()||lookups.has(p.id))continue;
    const result=await service.players(p.name,false,true,async()=>directory);
    if(result.warning==='source_unavailable')throw Error('search_unavailable');
    lookups.set(p.id,result.items.map(({id,discovery})=>({id,discovery})));
  }
  return lookups;
}

export async function audit({capturedAt,rows,reserved,maps,archive},compare=false,recent=false,checkTeams=false,sample=false,checkMaps=false){
  if((sample&&checkTeams)||(checkMaps&&(sample||compare||recent||checkTeams)))throw Error('incompatible_cache_mode');
  if(sample)recent=true;
  const at=new Date(capturedAt).toISOString();
  if(typeof capturedAt!=='string'||!Array.isArray(rows)||!Array.isArray(reserved)||rows.some(r=>
    !/^[a-f0-9]{64}$/.test(r.sha256)||!(Date.parse(r.fetchedAt)<=Date.parse(at))))throw Error('invalid_snapshot');
  coverage(rows,{},reserved);
  const db=createDatabase(process.env.DATABASE_URL);
  try{
    const shared=await withRegistry(process.env.RESEARCH_DATABASE_URL,process.env.LINEUP_SYNC_SSH_DIR,readSharedCatalogue);
    if(!shared)throw Error('missing_shared_catalogue');
    let registry,directory;
    if(sample||checkMaps){
      const cached=await new RosterCatalogueRepository(db).cached('registry');
      if(!cached?.fresh)throw Error('missing_cached_registry');
      registry=cached.observation;
      registryHints(registry,new Date().toISOString());
    }else{
      const service=new RosterCatalogueService(db,undefined,liveCatalogueProvider(process.env.DATABASE_URL));
      registry=await service.refreshRegistry();
      if(checkTeams)directory=await service.source('directory');
    }
    const snapshot=await db.transaction().setIsolationLevel('repeatable read').execute(async tx=>{
      await sql`SET TRANSACTION READ ONLY`.execute(tx);
      const local=await localSnapshot(tx,compare||recent||checkTeams?{rows,shared,registry,recent:recent||checkTeams,directory}:null);
      const now=new Date().toISOString();
      const sources={local:local.profiles,shared:sharedHints(shared.data),openDota:registryHints(registry,now)};
      const inventory=coverageInventory(rows,sources,[...reserved,...local.claims.map(c=>c.account)]);
      const report=summarizeCoverage(rows,inventory,local.lookups,local.history);
      const searchSample=sample===true?await readSearchCache(tx,rows,inventory,local):undefined;
      let personas;
      if(['names','personas','personas-live'].includes(checkMaps)){
        const evidence=mapNameEvidence(rows,inventory,maps,now,
          {localClaims:local.claims,profiles:Object.values(sources).flat()});
        report.mapNames=summarizeMapNames(evidence);
        if(checkMaps!=='names')personas={evidence,selection:await planFromCache(tx,evidence.lookup)};
      }else if(checkMaps){
        report.mapEvidence=summarizeMapEvidence(await readMapEvidence(tx,rows,inventory,maps,archive,now));
      }
      return {local,now,sources,report,inventory,searchSample,personas};
    });
    const {local,now,sources,report,inventory}=snapshot;
    if(snapshot.personas){
      const {evidence,selection}=snapshot.personas;
      const runtime=checkMaps==='personas-live'?createProviderRuntime(process.env,maxLookups):null;
      try{
        const service=runtime?new RosterCatalogueService(db,undefined,key=>runtime.client.getMatchSource(key.slice(4))):null;
        const cache=new RosterCatalogueRepository(db);
        const read=async id=>{
          if(service)return service.source('map:'+id);
          const entry=await cache.cached('map:'+id);
          return entry?.fresh?entry.observation:null;
        };
        const result=await checkPersonas(evidence,selection,read,!!runtime);
        report.mapPersonas={...result.summary,attempts:runtime?.client.requestsUsed??0,completedAt:new Date().toISOString()};
      }finally{await runtime?.close();}
    }
    let {searchSample}=snapshot;
    if(sample==='live'){
      const plan=searchSelection(rows,inventory.missing,local);
      const service=new RosterCatalogueService(db,undefined,liveCatalogueProvider(process.env.DATABASE_URL));
      searchSample=await searchSampleReport(plan,inventory,(key,name)=>service.source(key,name),
        accounts=>localProAccounts(db,accounts));
    }
    const missing=new Set(rows.flatMap(r=>r.players.filter(p=>p.links===0).map(p=>p.id)));
    const localIds=new Set(local.claims.filter(c=>missing.has(c.id)).map(c=>c.id));
    const times=rows.map(r=>new Date(r.fetchedAt).toISOString()).sort();
    const peer=shared.data.players.flatMap(p=>p.observations.filter(o=>o.origin==='pc2').map(o=>o.recordedAt)).sort();
    return {
      format:'preparation-account-coverage-v1',checkedAt:now,
      rosters:{capturedAt:at,oldest:times[0]??null,newest:times.at(-1)??null,
        stages:new Set(rows.map(r=>r.stage)).size,receipts:new Set(rows.map(r=>r.sha256)).size},
      local:{profiles:sources.local.length,linkedProviderIds:localIds.size},
      shared:{profiles:sources.shared.length,publishedAt:shared.publishedAt,sha256:shared.sha256,
        newestPC2Observation:peer.at(-1)??null},
      openDota:{profiles:sources.openDota.length,fetchedAt:registry.source.fetchedAt,sha256:registry.source.payloadSha256},
      ...(directory?{directory:directory.source}:{}),
      ...report,...(searchSample?{searchSample}:{})
    };
  }finally{await db.destroy();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const input=JSON.parse(readFileSync(0,'utf8'));
    const cache=process.argv.includes('--search-cache'),live=process.argv.includes('--search-sample');
    const modes=new Map([['--map-names','names'],['--map-evidence',true],
      ['--map-personas','personas'],['--map-personas-live','personas-live']]);
    const flags=process.argv.slice(2).filter(flag=>flag.startsWith('--map-'));
    if((cache&&live)||flags.length>1||(flags.length&&!modes.has(flags[0])))throw Error('incompatible_cache_mode');
    const report=await audit(input,process.argv.includes('--compare-search'),
      process.argv.includes('--recent-maps'),process.argv.includes('--team-directory'),live?'live':cache,
      modes.get(flags[0])??false);
    console.log(JSON.stringify(report,null,2));
    if(report.searchSample?.failure||report.mapPersonas?.failed)process.exitCode=1;
  }catch(error){
    if(error.message==='missing_cached_registry')console.error('Для проверки поиска нужен свежий локальный справочник OpenDota /proPlayers.');
    else if(error.message==='incompatible_cache_mode')console.error('Запускайте каждый режим --map-* отдельно. Режимы --search-cache, --search-sample и --team-directory несовместимы друг с другом.');
    else console.error('Не удалось сверить заявки. Проверьте выгрузку, подключение к БД и доступность каталогов.');
    process.exitCode=1;
  }
}
