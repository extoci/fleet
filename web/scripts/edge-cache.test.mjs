import { expect, test } from 'bun:test';
import { edgeCacheControl } from '../edge-cache.ts';

const url = 'https://fleet.extoci.lol/docs/cli';
const page = (headers = {}, status = 200) =>
  new Response('page', {
    status,
    headers: {
      'content-type': 'text/html;charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });

test('caches rendered pages and navigation payloads at the edge', () => {
  expect(edgeCacheControl(new Request(url), page())).toContain('max-age=3600');
  const flight = page({ 'content-type': 'text/x-component;charset=utf-8' });
  expect(edgeCacheControl(new Request(`${url}.rsc?__rsc=`), flight)).toContain('max-age=3600');
  const themed = new Request(url, { headers: { cookie: 'color-theme=light' } });
  expect(edgeCacheControl(themed, page())).toContain('max-age=3600');
});

test('never shares a page rendered for one visitor', () => {
  for (const cookie of [
    'holo-config-override=a:b',
    'color-theme=dark; holocron-banner-dismissed=Hi',
    'unknown=1',
  ]) {
    expect(edgeCacheControl(new Request(url, { headers: { cookie } }), page())).toBeUndefined();
  }
  for (const query of ['configOverride=a:b', '%63onfigOverride=a:b', '__rsc=&unknown=1']) {
    expect(edgeCacheControl(new Request(`${url}?${query}`), page())).toBeUndefined();
  }
  expect(edgeCacheControl(new Request(url), page({ 'set-cookie': 'a=b' }))).toBeUndefined();
});

test('leaves errors, redirects, writes and explicit policies alone', () => {
  for (const status of [302, 404, 500]) {
    expect(edgeCacheControl(new Request(url), page({}, status))).toBeUndefined();
  }
  expect(edgeCacheControl(new Request(url, { method: 'POST' }), page())).toBeUndefined();
  expect(
    edgeCacheControl(new Request(url), page({ 'cache-control': 's-maxage=300' })),
  ).toBeUndefined();
  expect(
    edgeCacheControl(new Request(url), page({ 'content-type': 'application/json' })),
  ).toBeUndefined();
});
