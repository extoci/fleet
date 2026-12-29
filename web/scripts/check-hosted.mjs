import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const site = new URL(process.argv[2] || 'https://fleet.extoci.lol');
const preview = /^fleet-[a-z0-9-]+-exoticlols-projects\.vercel\.app$/.test(site.host);
assert(site.protocol === 'https:' && (preview || site.host === 'fleet.extoci.lol'), 'Fleet URL');
const secret = preview && process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

async function get(path, headers = {}, status = 200) {
  const url = new URL(path, site);
  assert.equal(url.origin, site.origin);
  const response = await fetch(url, {
    headers: secret ? { ...headers, 'x-vercel-protection-bypass': secret } : headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, status, path);
  const cache = response.headers.get('x-vercel-cache');
  console.log(path, Object.keys(headers).join(',') || 'anonymous', cache);
  return { cache, body: await response.text(), headers: response.headers };
}

for (const path of ['/', '/docs/cli.rsc?__rsc=']) {
  const first = await get(path);
  if (path === '/') {
    const links = [...first.body.matchAll(/<link rel="stylesheet" href="(\/[^"]+)"/g)];
    const css = await Promise.all(links.map(([, href]) => get(href)));
    assert(
      css.some(({ body }) => body.includes('.fleet-landing')),
      'Landing CSS',
    );
  } else {
    assert.match(first.headers.get('content-type') ?? '', /^text\/x-component/);
    assert(first.body.length > 0 && first.headers.has('x-spiceflow-deployment-id'));
  }
  for (const wait of [1000, 3000, 6000, 10000, 20000, 20000]) {
    await delay(wait);
    if ((await get(path)).cache === 'HIT') break;
  }
  assert.equal((await get(path)).cache, 'HIT', path);
  for (const headers of [{ cookie: 'color-theme=dark' }, { authorization: 'Bearer test' }]) {
    const result = await get(path, headers);
    assert.match(result.headers.get('cache-control') ?? '', /no-store/);
    assert(!['HIT', 'STALE'].includes(result.cache));
  }
  assert.equal((await get(path)).cache, 'HIT', path);
}
const config = await get('/?configOverride=preview');
assert.match(config.headers.get('cache-control') ?? '', /no-store/);
await get('/docs/cli.rsc?__rsc=', { 'x-spiceflow-deployment-id': 'older' }, 204);
await get('/__fleet_shared/docs/cli', {}, 404);
