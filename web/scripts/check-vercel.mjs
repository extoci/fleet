import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkContent, projectRoot } from './check-content.mjs';

const { pages } = checkContent();
const output = join(projectRoot, '.vercel/output');
const config = JSON.parse(await readFile(join(output, 'config.json'), 'utf8'));
assert.equal(config.version, 3, 'Vercel Build Output API v3');
assert(
  config.routes.some((route) => route.handle === 'filesystem'),
  'Static CDN routing',
);
assert(
  config.routes.some((route) => route.src === '/(.*)' && route.dest === '/'),
  'Server fallback routing',
);

// Apply the packaged route conditions before invoking the isolated function.
const [guard, shared] = config.routes;
assert.equal(guard.status, 404);
assert(new RegExp(guard.src).test('/__fleet_shared/docs/cli'));
assert.deepEqual(shared.methods, ['GET', 'HEAD']);
assert.equal(shared.continue, true);
const [transform] = shared.transforms;
assert.equal(transform.type, 'request.path');
assert.equal(transform.op, 'set');
function routed(path, headers) {
  const request = new Request(`https://fleet.extoci.lol${path}`, { headers });
  const url = new URL(request.url);
  for (const { type, key } of shared.missing) {
    if ((type === 'header' ? request.headers : url.searchParams).has(key)) return request;
  }
  url.pathname = url.pathname.replace(new RegExp(shared.src), transform.args);
  return new Request(url, request);
}

const functionRoot = join(output, 'functions/index.func');
const functionConfig = JSON.parse(await readFile(join(functionRoot, '.vc-config.json'), 'utf8'));
assert.equal(functionConfig.runtime, 'nodejs22.x', 'Node runtime matches package engines');
assert.equal(functionConfig.supportsResponseStreaming, true, 'Streaming enabled');
for (const asset of [
  'fleet-light.svg',
  'fleet-dark.svg',
  'favicon.svg',
  'fonts/GeistPixel-Square.woff2',
  'install',
  'install.sh',
  'install.ps1',
]) {
  assert((await stat(join(output, 'static', asset))).size > 0, `CDN asset ${asset}`);
}

// Resolve dependencies from the function bundle, outside the project's node_modules.
const isolatedRoot = await mkdtemp(join(tmpdir(), 'fleet-vercel-'));
const originalCwd = process.cwd();
try {
  await cp(functionRoot, isolatedRoot, { recursive: true });
  process.chdir(isolatedRoot);
  const { default: handler } = await import(
    pathToFileURL(join(isolatedRoot, functionConfig.handler)).href
  );
  assert.equal(typeof handler.fetch, 'function', 'Vercel fetch handler');
  const request = (path) => handler.fetch(routed(path));

  for (const [route, page] of pages) {
    const response = await request(route);
    assert.equal(response.status, 200, route);
    assert(response.headers.has('vercel-cdn-cache-control'), route);
    const html = (await response.text()).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    assert.equal([...html.matchAll(/<h1(?:\s|>)/g)].length, 1, `${route}: rendered H1`);
    assert(html.includes(`<title>${page.title} - Fleet</title>`), `${route}: title`);
    assert(
      !html.includes('MDX Error') && !html.includes('Internal Server Error'),
      `${route}: render error`,
    );
    const stylesheets = [...html.matchAll(/<link rel="stylesheet" href="(\/[^"]+)"/g)];
    const css = await Promise.all(
      stylesheets.map(([, href]) => readFile(join(output, 'static', href), 'utf8')),
    );
    assert(css.join('').includes('.fleet-landing'), `${route}: links style.css`);
    const markdownRoute = route === '/' ? '/index.md' : `${route}.md`;
    const markdown = await request(markdownRoute);
    assert.equal(markdown.status, 200, markdownRoute);
    assert((await markdown.text()).includes(page.title), `${markdownRoute}: exported title`);
    console.log(`PASS packaged handler ${route} + markdown`);
  }

  // Rendered pages are cached at the edge, except those that depend on the visitor.
  const handle = (path, headers) => handler.fetch(routed(path, headers));
  for (const path of ['/', '/docs/cli', '/index.rsc?__rsc=', '/docs/cli.rsc?__rsc=']) {
    const response = await handle(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('vercel-cdn-cache-control') ?? '', /^max-age=\d+/, path);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=0, must-revalidate', path);
    const vary = response.headers.get('vary')?.toLowerCase().split(/,\s*/);
    assert(!vary?.includes('cookie'), 'Vercel denies Vary: Cookie');
    for (const header of ['accept', 'x-spiceflow-deployment-id']) {
      assert(vary?.includes(header), `${path}: vary by ${header}`);
    }
    if (path.includes('.rsc')) {
      assert.match(response.headers.get('content-type'), /^text\/x-component/, path);
      assert(response.headers.get('x-spiceflow-deployment-id'), `${path}: deployment id`);
    }
    await response.body?.cancel();
  }
  // The edge ignores these headers, so a cacheable render must not change with them.
  const payload = '/docs/cli.rsc?__rsc=';
  const clean = await (await handle(payload)).text();
  for (const name of [
    'accept-language',
    'forwarded',
    'origin',
    'referer',
    'user-agent',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-holocron-chat-session',
    'x-react-server-render-mode',
    'x-rewrite-url',
    'x-spiceflow-prerender-origin',
    'x-spiceflow-prerender-token',
  ]) {
    const response = await handle(payload, { [name]: 'poison.example' });
    assert(response.headers.has('vercel-cdn-cache-control'), `${name}: cacheable`);
    assert.equal(await response.text(), clean, `${name}: does not change a cached render`);
  }
  const uncached = async (path, headers, status) => {
    const response = await handle(path, headers);
    assert.equal(response.status, status, path);
    assert.equal(response.headers.get('vercel-cdn-cache-control'), null, `${path}: not cached`);
    await response.body?.cancel();
    return response;
  };
  for (const path of ['/', '/docs/cli.rsc?__rsc=']) {
    for (const headers of [
      { cookie: 'holocron-banner-dismissed=x' },
      { cookie: 'color-theme=light' },
      { cookie: 'holo-config-override=a:b' },
      { authorization: 'Bearer test' },
    ]) {
      assert.notEqual(routed(path, headers).url, routed(path).url, 'Separate CDN keys');
      await uncached(path, headers, 200);
    }
  }
  assert.equal(new URL(routed('/?configOverride=preview').url).pathname, '/');
  await uncached('/?configOverride=preview', {}, 200);
  await uncached('/?unknown=1', {}, 200);
  await uncached('/this-page-does-not-exist', {}, 404);
  const markdownRedirect = await uncached('/docs/cli', { accept: 'text/markdown' }, 302);
  assert(markdownRedirect.headers.get('location').endsWith('/docs/cli.md'), 'Agent markdown');
  // A tab from an older deploy must still be told to reload.
  await uncached('/docs/cli.rsc?__rsc=', { 'x-spiceflow-deployment-id': 'older' }, 204);

  const redirect = await request('/docs');
  assert([301, 302, 307, 308].includes(redirect.status), '/docs redirects');
  assert.equal(
    new URL(redirect.headers.get('location'), 'https://fleet.extoci.lol').pathname,
    '/docs/overview',
  );
  assert.equal((await request('/this-page-does-not-exist')).status, 404, 'Missing route');

  for (const route of ['/sitemap.xml', '/llms.txt', '/llms-full.txt', '/docs.zip']) {
    const response = await request(route);
    assert.equal(response.status, 200, route);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert(bytes.length > 30, `${route}: empty export`);
    if (route === '/docs.zip')
      assert.equal(String.fromCharCode(...bytes.slice(0, 2)), 'PK', 'ZIP signature');
  }
} finally {
  process.chdir(originalCwd);
  await rm(isolatedRoot, { recursive: true, force: true });
}
console.log(
  'Vercel output and packaged fetch-handler checks passed. This is not a hosted deployment test.',
);
