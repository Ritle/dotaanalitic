import {readFileSync} from 'node:fs';
import {namedArchiveRows} from './bo3-archive-dump.mjs';
import {sha} from './bo3-binding-preview.mjs';
import {valveMembershipSource} from './series-membership-core.mjs';

export const defaultArchive='tools/research/bo3-binding-archive.json';
export function loadBindingArchive(archivePath=defaultArchive,withReferences=false) {
  const manifestBytes=readFileSync(archivePath);
  const manifest=JSON.parse(manifestBytes);
  if(manifest.format!=='bo3-binding-archive-v1') throw new Error('Неизвестный формат архива.');
  function verified(file) {
    const bytes=readFileSync(file.path);
    if(sha(bytes)!==file.sha256) throw new Error('Контрольная сумма файла изменилась: '+file.path);
    return bytes;
  }
  verified(manifest.dump);
  const aliasAudit=JSON.parse(verified(manifest.aliases));
  const metadata=JSON.parse(verified(manifest.metadata));
  if(aliasAudit.format!=='s3-09-bo3-2026-candidate-audit-v1' || metadata.format!=='bo3-historical-map-metadata-v1')
    throw new Error('Неизвестный формат перечня серий или карт.');
  const details=[],detailFiles=[];
  for(const file of manifest.details) {
    try { details.push(...JSON.parse(verified(file)));detailFiles.push(file.sha256); }
    catch(error) { if(error.code!=='ENOENT') throw error; }
  }
  const rows=name=>namedArchiveRows(manifest.dump.path,name);
  const archive={manifest,receipts:rows('journal_provider_result_receipts'),
    bindings:rows('expected_roster_catalogue_bindings'),teams:rows('teams'),schedules:rows('upcoming_source_observations'),
    aliases:aliasAudit.pandaAliases,metadata:metadata.rows,scopes:manifest.scopes,details,
    evidence:{manifestSha256:sha(manifestBytes),dumpSha256:manifest.dump.sha256,metadataSha256:manifest.metadata.sha256,
      aliasesSha256:manifest.aliases.sha256,detailFiles}};
  if(withReferences) archive.references=rows('provider_reference_snapshots');
  for (const pin of manifest.results??[]) {
    const {observation,recordedAt}=JSON.parse(verified(pin));
    const fixture=String(observation?.data?.id);
    const source=observation?.source;
    const previous=archive.receipts.filter(r=>r.provider_match_id===fixture);
    if(!/^[1-9]\d{0,18}$/.test(fixture) || fixture!==pin.fixture ||
      observation?.data?.status!=='finished' ||
      source?.provider!=='pandascore' || source.endpoint!=='/matches/'+fixture ||
      !(Date.parse(source.fetchedAt)<=Date.parse(recordedAt)) ||
      previous.some(r=>!(Date.parse(r.recorded_at)<Date.parse(source.fetchedAt)))) {
      throw new Error('RESULT_ARCHIVE_CONFLICT');
    }
    const id=archive.receipts.reduce((max,r)=>BigInt(r.id)>max?BigInt(r.id):max,0n)+1n;
    const observation_text=JSON.stringify(observation);
    // A series receipt does not make a legacy first-map decision terminal.
    archive.receipts.push({id:String(id),provider_match_id:fixture,recorded_at:recordedAt,
      observation_text,observation_sha256:sha(observation_text),terminal:'f'});
  }
  if(manifest.valve) {
    const pin=manifest.valve,bytes=verified(pin);
    archive.valve=valveMembershipSource(bytes,{...pin,file:pin.path},pin.path);
    archive.valve.seriesInfos=JSON.parse(bytes).series_infos.map(s=>({
      seriesId:String(s.series_id),mapIds:s.match_ids.map(String)
    }));
  }
  verified(manifest.dump);
  return archive;
}
