import assert from 'node:assert/strict';
import {withRegistry} from '../../../../apps/api/dist/modules/lineup-sync/transport.js';
import {readSnapshot,sha} from '../../../research/research-inputs.mjs';
import {reservedEditions} from '../../../research/bo3-fresh-paired-screen.mjs';
import {readIndexSnapshot} from '../../../research/bo3-vps/history-coverage.mjs';
import {readR4,h2R4Sha256} from '../../../research/h2-screen-sources.mjs';
import {readSharedH2Reservation} from '../../../research/dl30-h2-shared-membership.mjs';
import {dl30Reservation,reviewedBindings} from '../../../research/dl30-playoff-exposure.mjs';

// The overlap report is diagnostic only. No exposure snapshot or admission is written.
export async function inspectRegistry(client){
  const index=await readIndexSnapshot(client);
  const bytes=await readR4(client);
  assert(bytes&&sha(bytes)===h2R4Sha256,'r4_changed');
  const r4=JSON.parse(bytes);
  const reservation=await readSharedH2Reservation(client);
  assert(reservation?.sha256===dl30Reservation&&reservation.data.baselineSha256===h2R4Sha256);
  assert(reservation.data.registryRevisions.every(r=>index.revisions.includes(r)));
  const bindings=reviewedBindings().filter(row=>reservation.data.slots.includes(row.slot));
  assert.equal(bindings.length,reservation.data.slots.length);
  const {rows:[tables]}=await client.query(`SELECT to_regclass('public.research_cohort_claims') AS claims,
    to_regclass('public.research_cohort_receipts') AS receipts`);
  assert.equal(Boolean(tables.claims),Boolean(tables.receipts),'partial_registry');
  const claims=tables.claims?(await client.query(`SELECT c.namespace,c.external_id::text AS id
    FROM public.research_cohort_receipts r LEFT JOIN public.research_cohort_claims c
      ON c.cohort_key=r.cohort_key AND c.namespace IN ('map','opendota_series')`)).rows:null;
  assert(!claims||claims.every(c=>c.id&&/^[1-9]\d*$/.test(c.id)),'unknown_claim_membership');
  const editions=await reservedEditions();
  // Valve league identifiers, never PandaScore edition or meeting numbers.
  const protectedLeagues=[...new Set([...editions,'20208','20635'])].sort();
  return {checkedAt:index.checkedAt,revisions:index.revisions.length,revisionsSha:sha(index.revisions.join('')),
    protectedLeagues,claims,r4Sha:h2R4Sha256,reservationSha:dl30Reservation,
    reservedMaps:bindings.flatMap(b=>b.mapIds),reservedSeries:bindings.map(b=>b.seriesId),
    listedMaps:index.inventory.mapIds,listedSeries:index.inventory.openDotaSeriesIds,
    r4Maps:r4.mapIds,r4Series:r4.openDotaSeriesIds,pointers:index.ids};
}

export async function registrySnapshot(){
  const url=process.env.RESEARCH_DATABASE_URL;
  return withRegistry(url,process.env.LINEUP_SYNC_SSH_DIR,()=>readSnapshot(url,inspectRegistry,
    {connectionTimeoutMillis:5000,statement_timeout:30000}));
}
