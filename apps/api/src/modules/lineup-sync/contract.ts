import {z} from 'zod';
import {CatalogIdSchema as id} from '@dota/contracts';

export const SyncStatusSchema=z.object({
  state:z.enum(['disabled','pending','sending','retry','conflict','synced']),
  verifiedAt:z.iso.datetime().nullable(),
  items:z.array(z.object({teamId:id,providerTeamId:id.optional(),tournamentId:id.optional(),
    bindingRevision:z.number().int().positive().optional(),roleRevision:z.number().int().nonnegative(),
    state:z.enum(['full','accounts','separate','roles','unverified'])}).strict())
}).strict();
export type SyncStatus=z.infer<typeof SyncStatusSchema>;
