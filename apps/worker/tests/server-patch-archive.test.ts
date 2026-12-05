import {expect,test,vi} from 'vitest';
import {inspectServerPatch} from '../src/server-patch-archive.js';

const sha='a'.repeat(40),at=new Date('2026-12-01Z');
const commit={sha,commit:{message:'6998 | files\nhttps://steamdb.info/patchnotes/27026155/'}};
const inf='appID=570\nServerVersion=6998\nClientVersion=6998\n';
const notes='"patch_manifest"\n{\n\t""\n\t{\n\t\t"patch_name"\t"patch 7.42a"\n\t\t"patch_date"\t"2026-11-24"\n\t}\n}\n';
test('uses the same immutable revision for identity and final packaged notes',async()=>{
  const read=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([commit]))
    .mockResolvedValueOnce(new Response(inf)).mockResolvedValueOnce(new Response(notes));
  expect(await inspectServerPatch(6998,at,read)).toMatchObject({revision:sha,patchLabel:'7.42a',steamBuildId:'27026155'});
  expect(read.mock.calls.slice(1).every(([url])=>String(url).includes('/'+sha+'/game/dota/'))).toBe(true);
});
test('refuses ambiguous commits, wrong app, incomplete notes and rate-limited archive',async()=>{
  const duplicate=vi.fn<typeof fetch>().mockResolvedValue(Response.json([commit,commit]));
  expect(await inspectServerPatch(6998,at,duplicate)).toBeNull();
  expect(duplicate).toHaveBeenCalledTimes(1);
  const mismatch=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([commit])).mockResolvedValueOnce(new Response(inf.replace('570','571')));
  expect(await inspectServerPatch(6998,at,mismatch)).toBeNull();
  const partial=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([commit])).mockResolvedValueOnce(new Response(inf))
    .mockResolvedValueOnce(new Response(notes+'unexpected data'));
  expect(await inspectServerPatch(6998,at,partial)).toBeNull();
  const limited=vi.fn<typeof fetch>().mockResolvedValue(new Response(null,{status:429,headers:{'Retry-After':'600'}}));
  await expect(inspectServerPatch(6998,at,limited)).rejects.toMatchObject({waitMs:600000});
});
