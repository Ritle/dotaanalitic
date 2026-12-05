import {createHash} from 'node:crypto';
import {z} from 'zod';
import {CurrentAccountSelectionSchema,ReviewedCurrentProfileSchema,IdentityTimeSchema,Steam32Schema,RoleProfileObservationSchema} from '@dota/contracts';
import {PlayerSchema} from './schemas.js';
const Capture=z.object({schemaVersion:z.literal(1),mode:z.literal('current_profile_capture'),accountId:Steam32Schema,
  observation:z.object({rawBody:z.string().max(1024*1024),source:z.object({provider:z.literal('opendota'),endpoint:z.string(),
    fetchedAt:IdentityTimeSchema,knownAt:z.null(),payloadSha256:z.string().regex(/^[a-f0-9]{64}$/)})}),
  stratzProfile:RoleProfileObservationSchema.optional()});
const DisplayProfile=z.object({profile:z.object({steamid:z.string().regex(/^\d{17}$/),
  name:z.string().max(256).nullish(),personaname:z.string().max(256).nullish()})});
const Sha=z.string().regex(/^[a-f0-9]{64}$/);
const TournamentReview=z.object({checkedAt:IdentityTimeSchema,verifiedAt:IdentityTimeSchema,
  records:z.array(z.object({accountId:Steam32Schema,steam64:z.string().regex(/^\d{17}$/),
    matchId:z.string().regex(/^[1-9]\d*$/),name:z.string().trim().min(1).max(120),
    sourceUrl:z.url({protocol:/^https$/}).max(512),replaySha256:Sha,
    openDotaSource:z.object({provider:z.literal('opendota'),endpoint:z.string(),fetchedAt:IdentityTimeSchema,payloadSha256:Sha}),
  })).min(1).max(1000)});

export function prepareCurrentProfile(input:unknown,reportSha256:string,selectionInput:unknown,
  tournamentEvidence?:{rawBody:string;sha256:string}){
  const capture=Capture.parse(input),selection=CurrentAccountSelectionSchema.parse(selectionInput),observation=capture.observation;
  if(selection.accountIds.length!==1||selection.accountIds[0]!==capture.accountId||observation.source.endpoint!==`/players/${capture.accountId}`||
    createHash('sha256').update(observation.rawBody).digest('hex')!==observation.source.payloadSha256)throw new Error('profile_source_binding');
  const raw:unknown=JSON.parse(observation.rawBody),identity=PlayerSchema.parse(raw);
  if(identity.profile?.account_id!==capture.accountId)throw new Error('profile_account_mismatch');
  const {profile}=DisplayProfile.parse(raw);
  const stratz=capture.stratzProfile;
  if(stratz&&tournamentEvidence)throw new Error('multiple_profile_alias_sources');
  let professionalAlias;
  if(stratz){
    const [player]=stratz.players;
    const name=player?.name?.trim();
    if(stratz.provider!=='stratz'||stratz.sourceKey!==`stratz:player:${capture.accountId}`||
      stratz.players.length!==1||player?.accountId!==capture.accountId||player.providerPlayerId!==capture.accountId||!name)
      throw new Error('professional_alias_binding');
    const openDotaName=profile.name?.trim();
    if(openDotaName&&openDotaName.toLowerCase()!==name.toLowerCase())
      throw new Error('professional_alias_conflict');
    professionalAlias={accountId:capture.accountId,sourceKey:stratz.sourceKey,
      name,payloadSha256:stratz.payloadSha256,fetchedAt:stratz.fetchedAt};
  }
  let tournamentAlias;
  if(tournamentEvidence){
    if(createHash('sha256').update(tournamentEvidence.rawBody).digest('hex')!==tournamentEvidence.sha256)
      throw new Error('tournament_alias_report_hash');
    const report=TournamentReview.parse(JSON.parse(tournamentEvidence.rawBody));
    const rows=report.records.filter(row=>row.accountId===capture.accountId);
    const [row]=rows;
    if(rows.length!==1||!row||row.steam64!==profile.steamid||report.checkedAt>report.verifiedAt||
      row.openDotaSource.endpoint!==observation.source.endpoint||
      row.openDotaSource.fetchedAt!==observation.source.fetchedAt||
      row.openDotaSource.payloadSha256!==observation.source.payloadSha256||
      observation.source.fetchedAt>report.checkedAt)
      throw new Error('tournament_alias_binding');
    const openDotaName=profile.name?.trim();
    if(openDotaName&&openDotaName.toLowerCase()!==row.name.toLowerCase())
      throw new Error('professional_alias_conflict');
    tournamentAlias={accountId:row.accountId,matchId:row.matchId,name:row.name,sourceUrl:row.sourceUrl,
      reportSha256:tournamentEvidence.sha256,replaySha256:row.replaySha256,reviewedAt:report.verifiedAt};
  }
  const alias=professionalAlias?.name||tournamentAlias?.name||profile.name?.trim()||profile.personaname?.trim();
  if(!alias)throw new Error('profile_alias_missing');
  const review=ReviewedCurrentProfileSchema.parse({schemaVersion:1,policyVersion:'reviewed-current-profile-v1',reviewedAt:selection.reviewedAt,
    source:{reportSha256,payloadSha256:observation.source.payloadSha256,url:`https://api.opendota.com/api/players/${capture.accountId}`,
      knownAt:observation.source.fetchedAt,fetchedAt:observation.source.fetchedAt},
    ...(professionalAlias?{professionalAlias}:{}),
    ...(tournamentAlias?{tournamentAlias}:{}),
    accounts:[{accountId:capture.accountId,steam64:profile.steamid,alias}]});
  return {review,warnings:['CURRENT_ACCOUNT_IDENTITY_ONLY','PROFILE_IS_NOT_PRO_OR_LINEUP_PROOF','NO_HISTORICAL_BACKDATE']};
}
