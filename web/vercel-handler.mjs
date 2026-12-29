import app from './rsc/index.js';
import { edgeCacheControl } from './edge-cache.mjs';

const prefix = '/__fleet_shared';
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(prefix + '/')) return app.fetch(request);
    url.pathname = url.pathname.slice(prefix.length);
    const original = new Request(url, request);
    const response = await app.fetch(original);
    const policy = edgeCacheControl(original, response);
    if (policy) {
      response.headers.set('vercel-cdn-cache-control', policy);
      response.headers.set('cache-control', 'public, max-age=0, must-revalidate');
      response.headers.append('vary', 'Accept, X-Spiceflow-Deployment-Id');
    }
    return response;
  },
};
