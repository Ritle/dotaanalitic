import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {retryAfterMilliseconds} from '../../packages/ingestion/dist/index.js';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export async function requestSource(url, fetcher, headers, budget) {
  await budget?.beforeRequest();
  const response = await fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(25000) });
  const remaining = response.headers.get('x-rate-limit-remaining');
  const retryAfterMs = retryAfterMilliseconds(response.headers.get('retry-after'), Date.now());
  await budget?.observe(response.status, retryAfterMs,
    remaining !== null && /^\d+$/.test(remaining) ? Number(remaining) : null);
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Object.assign(new Error('source HTTP error'), { code: 'HTTP_' + response.status, retryAfterMs });
  }

  const reader = response.body?.getReader();
  assert(reader, 'source body missing');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      assert(size <= 16 * 1024 * 1024, 'source body too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const page = budget ? { number: response.headers.get('x-page'), size: response.headers.get('x-per-page'),
    total: response.headers.get('x-total'), hasNext: /rel\s*=\s*"?next\b/i.test(response.headers.get('link') ?? '') } : undefined;
  return { bytes: Buffer.concat(chunks), fetchedAt: new Date().toISOString(), page };
}

export async function requestExplorer(query,budget,{env=process.env,fetcher=fetch}={}) {
  await budget.beforeRequest();
  const url=new URL('https://api.opendota.com/api/explorer');
  url.searchParams.set('sql',query);
  const headers={Accept:'application/json'};
  if(env.OPENDOTA_API_KEY) headers.Authorization='Bearer '+env.OPENDOTA_API_KEY;
  const res=await fetcher(url,{headers,signal:AbortSignal.timeout(55000),redirect:'error'});
  const remaining=period=>{
    const v=res.headers.get('x-rate-limit-remaining-'+period);
    return v!==null && /^\d+$/.test(v)?Number(v):null;
  };
  const retryAfterMs=retryAfterMilliseconds(res.headers.get('retry-after'),Date.now());
  await budget.observe(res.status,retryAfterMs,
    {minute:remaining('minute'),day:remaining('day'),month:remaining('month')});
  if(!res.ok) {
    const message=(await res.text()).slice(0,8192);
    const detail=['AggregateError','statement timeout','syntax error','read-only','canceling statement'].find(s=>message.includes(s));
    throw Object.assign(new Error('OpenDota HTTP '+res.status+(detail?' '+detail:'')),{retryAfterMs});
  }
  const body=await res.text();assert(body.length<4*1024*1024);
  if(env.OPENDOTA_API_KEY) assert(!body.includes(env.OPENDOTA_API_KEY),'unexpected source response');
  return {query,fetchedAt:new Date().toISOString(),body,sha256:sha(body)};
}
