import assert from 'node:assert/strict';
import test from 'node:test';
import {bounds, inWindow} from '../../tools/research/audit-h3-release-windows.mts';

function commit(server: string, at: string, build: number) {
  return {at, sha: server, message: server, steamBuildId: build,
    steamInf: `appID=570\r\nServerVersion=${server}\r\nClientVersion=${server}\r\n`};
}
const release = commit('100', '2025-01-02T00:00:00Z', 10);
const next = commit('101', '2025-01-03T00:00:00Z', 11);
const receipt = {label: '7.40', patchMention: '7.40', releaseSteamBuildId: 10, appId: 570, url: 'test',
  publishedAt: '2025-01-01T00:00:00Z', chronology: [release,next]};

test('uses observed server-build boundaries, with inclusive start and exclusive end at microsecond precision', () => {
  const window = bounds(receipt)!;
  const start = BigInt(Date.parse(release.at)) * 1000n, end = BigInt(Date.parse(next.at)) * 1000n;
  for (const [value, expected] of [[start - 1n,false], [start,true], [end - 1n,true], [end,false]] as const)
    assert.equal(inWindow(value.toString(),window), expected);
});

test('a zero official build ID yields no window even with a matching patch date', () => {
  assert.equal(bounds({...receipt, releaseSteamBuildId: 0}),null);
});

test('rejects ambiguous builds, an unbounded release and disagreement with server metadata', () => {
  for (const chronology of [[release], [release,release,next], [release,{...next,steamInf: release.steamInf}]])
    assert.throws(() => bounds({...receipt,chronology}));
});
