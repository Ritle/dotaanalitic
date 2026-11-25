export class QuickForecastFailure extends Error{
 constructor(readonly code:string,message:string,readonly leagueId:string|null=null){super(message);}
}
