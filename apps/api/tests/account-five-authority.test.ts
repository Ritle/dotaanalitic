import {afterEach,beforeEach,expect,test,vi} from 'vitest';
import {isApplicationConnection,withScheduleAuthority,type Db} from '@dota/db';
import {withOperations} from '../src/modules/lineup-sync/transport';
import {withAccountFiveAuthority} from '../src/modules/upcoming/account-five-store';
vi.mock('@dota/db',async original=>({...await original<typeof import('@dota/db')>(),
 isApplicationConnection:vi.fn(()=>true),configuredScheduleAuthority:vi.fn(()=> 'postgresql://sync_test@127.0.0.1:55433/dota_operations_stage'),withScheduleAuthority:vi.fn()}));
vi.mock('../src/modules/lineup-sync/transport',()=>({withOperations:vi.fn()}));
const local={} as Db,remote={} as Db,address='postgresql://pc1_test@127.0.0.1:55433/dota_registry';
beforeEach(()=>{vi.clearAllMocks();vi.mocked(isApplicationConnection).mockReturnValue(true);
 vi.stubEnv('VITEST','');vi.stubEnv('NODE_ENV','production');vi.stubEnv('RESEARCH_DATABASE_URL',address);vi.stubEnv('LINEUP_SYNC_SSH_DIR','synthetic-key-directory');
 vi.mocked(withOperations).mockImplementation(async(_address,_dir,action)=>action(remote));});
afterEach(()=>vi.unstubAllEnvs());
test('owner decisions use operator transport, never schedule/sync credentials',async()=>{
 const action=vi.fn(async db=>db===remote?'operator':'local');
 expect(await withAccountFiveAuthority(local,action)).toBe('operator');
 expect(withOperations).toHaveBeenCalledWith(address,'synthetic-key-directory',action);expect(withScheduleAuthority).not.toHaveBeenCalled();
});
test('missing operator configuration cannot fall back to schedule or local data',async()=>{
 vi.stubEnv('RESEARCH_DATABASE_URL','');const action=vi.fn();
 await expect(withAccountFiveAuthority(local,action)).rejects.toThrow('account_five_authority_not_configured');
 expect(action).not.toHaveBeenCalled();expect(withScheduleAuthority).not.toHaveBeenCalled();
});
test('operator permission failure is preserved without another writer',async()=>{
 const denied=Object.assign(new Error('permission denied'),{code:'42501'});vi.mocked(withOperations).mockRejectedValue(denied);const action=vi.fn();
 await expect(withAccountFiveAuthority(local,action)).rejects.toBe(denied);expect(action).not.toHaveBeenCalled();expect(withScheduleAuthority).not.toHaveBeenCalled();
});
test('isolated tests use their local fixture instead of configured operator credentials',async()=>{
 vi.stubEnv('VITEST','true');vi.stubEnv('NODE_ENV','test');const action=vi.fn(async db=>db===local);
 expect(await withAccountFiveAuthority(local,action)).toBe(true);expect(withOperations).not.toHaveBeenCalled();
});
test('an unrelated database cannot acquire the configured operator identity',async()=>{
 vi.mocked(isApplicationConnection).mockReturnValue(false);const action=vi.fn();
 await expect(withAccountFiveAuthority(local,action)).rejects.toThrow('account_five_authority_not_configured');expect(withOperations).not.toHaveBeenCalled();
});
