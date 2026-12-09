const before='2030-01-02T09:50:00.000000Z';
const first='2030-01-02T09:59:58.000010Z';
const scheduled='2030-01-02T10:00:00.000000Z';

export function groupedWindowReportFixture(){
  const slots=Array.from({length:9},(_,i)=>({slotId:String(9301+i),scheduledAt:scheduled}));
  const played=(n,winner)=>({slotId:String(n),status:'played',firstMapAt:first,teamAWon:winner,
    seriesId:String(n+1000),mapIds:[String(n*10),String(n*10+1)]});
  const issued=(n,probability,storedAt=before)=>({slotId:String(n),state:'issued',storedAt,
    scheduledAt:scheduled,openingMatches:true,probability});
  return {format:'synthetic-grouped-bo3-report-input-v1',syntheticOnly:true,inventoryComplete:true,
    registeredAt:'2030-01-01T10:00:00.000000Z',slots,
    outcomes:[played(9301,true),played(9302,false),played(9303,true),
      {slotId:'9304',status:'technical_played',firstMapAt:first},
      {slotId:'9305',status:'technical_unplayed'},{slotId:'9306',status:'cancelled'},
      played(9307,false),{slotId:'9308',status:'other_format'},played(9309,true)],
    forecasts:[issued(9301,0.8),issued(9302,0.99,first),issued(9304,0.95),
      issued(9307,0.3),{slotId:'9309',state:'unavailable',reason:'INSUFFICIENT_HISTORY'}]};
}
