export function syntheticMonitoring(now=new Date()){
 const observedAt=now.toISOString(),checkedAt=new Date(now.getTime()-60000).toISOString();
 return {format:'h2-monitor-status-v1' as const,observedAt,timer:'active' as const,enabled:true,
  nextAt:new Date(now.getTime()+3540000).toISOString(),service:'success' as const,receiptError:false,
  lastSuccessfulAt:checkedAt,lastPoll:{checkedAt,sha256:'a'.repeat(64),status:'unchanged' as const,
   editions:(['fissure-2027-january','dreamleague-31'] as const).map(key=>({
    key,health:'ok' as const,provider:'no_provider_stage_candidates',organizer:'section_unchanged',
    stages:0,meetings:null,pairs:null}))}};
}
