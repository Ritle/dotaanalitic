import type {PandaScoreQuotaRepository} from '@dota/db';
import {PandaScoreError,type PandaScoreBudget} from './client.js';

export class DurablePandaScoreBudget implements PandaScoreBudget{
  constructor(private readonly repository:PandaScoreQuotaRepository,private readonly sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms))){}
  async beforeRequest(){
    for(let i=0;i<3;i++){
      const p=await this.repository.claim();if(p.allowed)return;
      if(i<2&&p.retryAfterMs<=5000){await this.sleep(p.retryAfterMs+1);continue;}
      throw new PandaScoreError('source_rate_limited',null,null,p.retryAfterMs);
    }
  }
  observe(status:number,retryAfterMs:number|null,remaining:number|null){return this.repository.observe(status,retryAfterMs,remaining);}
}
