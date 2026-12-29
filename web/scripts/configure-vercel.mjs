import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkContent } from './check-content.mjs';

const output = '.vercel/output';
const root = join(output, 'functions/index.func');
const configPath = join(output, 'config.json');
const handlerPath = join(root, '.vc-config.json');
const config = JSON.parse(await readFile(configPath, 'utf8'));
const handler = JSON.parse(await readFile(handlerPath, 'utf8'));
if (handler.handler !== 'rsc/index.js') throw new Error('Unexpected Spiceflow entry');

// Vercel includes request.path overrides in the CDN key before lookup.
// Only known anonymous page and navigation requests enter the shared cache.
const paths = [...checkContent().pages.keys()].flatMap((page) => [
  page,
  (page === '/' ? '/index' : page) + '.rsc',
]);
const pattern = paths.map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
config.routes.unshift(
  { src: '/__fleet_shared/.*', status: 404 },
  {
    src: '^(' + pattern + ')$',
    methods: ['GET', 'HEAD'],
    missing: [
      { type: 'header', key: 'cookie' },
      { type: 'header', key: 'authorization' },
      { type: 'query', key: 'configOverride' },
    ],
    transforms: [{ type: 'request.path', op: 'set', args: '/__fleet_shared$1' }],
    continue: true,
  },
);
handler.handler = 'vercel-handler.mjs';
for (const name of [handler.handler, 'edge-cache.mjs']) await copyFile(name, join(root, name));
await writeFile(configPath, JSON.stringify(config, null, 2));
await writeFile(handlerPath, JSON.stringify(handler, null, 2));
