import {expect,it} from 'vitest';
import {testDatabase} from '../../../tests/helpers/postgres.js';
import {latestCatalogueEntry,readCatalogueBody,sql} from '../dist/index.js';
import {publishEntityCatalogue,combineEntityCatalogues} from '../../../tools/research/shared-entity-catalogue.mjs';
import {sha} from '../../../tools/research/exposure-ledger-core.mjs';

it('upgrades the legacy snapshot, serializes both PCs and skips clock-only repeats',async()=>{
  const {db,close}=await testDatabase();
  try{
    const at='2026-12-03T10:00:00.000Z';
    const source=(origin:string,id:string,name:string)=>({origin,observedAt:at,capturedAt:null,
      archiveInventorySha256:null,identityRevision:'7',players:[],teamLinks:[],playerLinks:[],
      teams:[{provider:'opendota',teamId:id,name,tag:null,recordedAt:at,fetchedAt:null,sourceSha256:null}]});
    const old=source('pc2','99','Older');
    const legacy=combineEntityCatalogues([old]);
    const body=Buffer.from(JSON.stringify(legacy)),entry=Buffer.from(JSON.stringify({format:'shared-research-report-v1',
      name:'dota-team-player-catalogue-seed.json',reportFormat:legacy.format,sha256:sha(body)}));
    for(const bytes of [body,entry]){
      await sql`INSERT INTO research_artifacts(sha256,body) VALUES(${sha(bytes)},${bytes})`.execute(db);
    }
    const pc1=source('pc1','10','One');
    const publish=(s:ReturnType<typeof source>)=>publishEntityCatalogue(db,s.origin,async()=>s);
    const first=await publish(pc1);
    expect(await readCatalogueBody(db,first.sha256)).toMatchObject({teams:[
      {teamId:'10'},{teamId:'99',observations:[{origin:'pc2',name:'Older'}]}]});
    const pc2=source('pc2','20','Two');
    const changed={...pc1,teams:[{...pc1.teams[0]!,name:'One renamed'}]};
    const changes=await Promise.all([publish(changed),publish(pc2)]);
    expect(changes.map(r=>r.status)).toEqual(['published','published']);
    const head=await latestCatalogueEntry(db);
    expect(await readCatalogueBody(db,head!.sha256)).toMatchObject({teams:[
      {teamId:'10',observations:[{origin:'pc1',name:'One renamed'}]},
      {teamId:'20',observations:[{origin:'pc2',name:'Two'}]}]});
    const count=async()=>(await sql`SELECT count(*)::int AS n FROM research_artifacts`.execute(db)).rows;
    const before=await count();
    expect(await publish({...changed,observedAt:'2026-12-04T10:00:00.000Z'})).toMatchObject({status:'unchanged',sha256:head!.sha256});
    await expect(publish({...old,identityRevision:'6'})).rejects.toThrow('older_local_catalogue');
    expect(await count()).toEqual(before);
    expect((await latestCatalogueEntry(db))?.sha256).toBe(head!.sha256);
  }finally{await close();}
},120000);
