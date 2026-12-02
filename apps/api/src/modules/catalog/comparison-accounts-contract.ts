import {z} from 'zod';
import {CatalogIdSchema, Steam32Schema} from '@dota/contracts';

const sourceUrl=z.url({protocol:/^https$/}).max(512).refine(value=>{
  const parsed=URL.parse(value);
  return parsed!==null && !parsed.username && !parsed.password;
});
export const AccountDecisionSchema=z.union([
  z.object({accountId:Steam32Schema,sourceUrl}).strict(),
  z.object({revokeId:CatalogIdSchema}).strict()
]);
export const ComparisonAccountsSchema=z.object({
  primary:z.object({id:CatalogIdSchema,name:z.string(),accountId:Steam32Schema.nullable()}),
  links:z.array(z.object({id:CatalogIdSchema,primaryId:CatalogIdSchema,additionalId:CatalogIdSchema,
    accountId:Steam32Schema,name:z.string(),sourceUrl,confirmedAt:z.iso.datetime()}))
});
