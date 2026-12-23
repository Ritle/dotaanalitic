import { z } from 'zod';
import {originSchema} from './modules/lineup-sync/snapshot.js';
import {registryUrl} from './modules/lineup-sync/transport.js';

const ConfigSchema = z.object({
  RANKED_PRACTICE_ENABLED:z.enum(['true','false']).default('false').transform(v=>v==='true'),
  ROLE_PROFILES_ENABLED:z.enum(['true','false']).default('false').transform(v=>v==='true'),
  STRATZ_API_TOKEN:z.preprocess(value=>typeof value==='string'?(value.trim()?value.trim().replace(/^Bearer\s+/i,''):undefined):value,z.string().trim().min(1).max(4096).regex(/^[!-~]+$/).optional()),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  LINEUP_SYNC_ORIGIN:originSchema.optional(),
  LINEUP_SYNC_ALIASES:z.enum(['true','false']).optional().transform(v=>v==='true'),
  LINEUP_SYNC_DATABASE:z.string().regex(/^[A-Za-z0-9_-]+$/).optional(),
  LINEUP_SYNC_SSH_DIR:z.string().min(1).optional(),
  DESCRIPTIVE_HISTORY_DATABASE_URL:z.preprocess(value=>value===''?undefined:value,z.url({protocol:/^postgres(ql)?$/}).optional()),
  MONITOR_DATABASE_URL: z.preprocess(value=>value===''?undefined:value,z.url({protocol:/^postgres(ql)?$/}).optional()),
  RESEARCH_DATABASE_URL: z.preprocess(value=>value===''?undefined:value,z.url({protocol:/^postgres(ql)?$/}).optional()),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  API_HOST: z.string().trim().min(1).default('127.0.0.1'),
  WEB_ORIGIN: z.url({ protocol: /^https?$/ }).default('http://localhost:5173'),
  AUTH_COOKIE_SECRET: z.preprocess(value => value === '' ? undefined : value, z.string().min(32).optional()),
  PANDASCORE_API_TOKEN:z.preprocess(value=>typeof value==='string'&&!value.trim()?undefined:value,z.string().trim().min(1).max(4096).regex(/^[!-~]+$/).optional())
}).superRefine((config, ctx) => {
  if(config.LINEUP_SYNC_ORIGIN){
    try{
      registryUrl(config.RESEARCH_DATABASE_URL??'');
      const local=new URL(config.DATABASE_URL);
      if(!config.LINEUP_SYNC_DATABASE||!['127.0.0.1','localhost','[::1]'].includes(local.hostname))throw new Error();
    }catch{ctx.addIssue({code:'custom',path:['LINEUP_SYNC_ORIGIN'],message:'Local databases required'});}
  }
  // Zod can run refinements after a format issue; preserve sanitized field-only
  // errors rather than letting URL() throw with the original input attached.
  if (!URL.canParse(config.WEB_ORIGIN)) return;
  const origin = new URL(config.WEB_ORIGIN);
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
    ctx.addIssue({code:'custom',path:['WEB_ORIGIN'],message:'Origin required'});
  if (origin.protocol !== 'https:' && (config.NODE_ENV === 'production' || !['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))
    ctx.addIssue({code:'custom',path:['WEB_ORIGIN'],message:'HTTPS required outside local development'});
  if (config.NODE_ENV === 'production' && !config.AUTH_COOKIE_SECRET)
    ctx.addIssue({code:'custom',path:['AUTH_COOKIE_SECRET'],message:'Persistent secret required'});
});

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = ConfigSchema.safeParse({...env,MONITOR_DATABASE_URL:env.MONITOR_DATABASE_URL?.trim()||env.PANDASCORE_SHARED_DATABASE_URL});
  if (!result.success) {
    // Include field names only; never echo environment values or secrets.
    const fields = [...new Set(result.error.issues.map(issue => issue.path.join('.')))];
    throw new Error(`Некорректная конфигурация: ${fields.join(', ')}`);
  }
  const config=result.data;
  if(config.LINEUP_SYNC_ORIGIN&&(config.NODE_ENV==='test'||new URL(config.DATABASE_URL).pathname!=='/'+config.LINEUP_SYNC_DATABASE))
    delete config.LINEUP_SYNC_ORIGIN;
  return { ...config, WEB_ORIGIN: new URL(config.WEB_ORIGIN).origin };
}
export type AppConfig = ReturnType<typeof readConfig>;
