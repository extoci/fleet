import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { app as docs } from '@holocron.so/vite/app'
import { Spiceflow } from 'spiceflow'

import { edgeCacheControl } from './edge-cache'
// Holocron only links its own CSS for a custom entry, so the entry must import ours.
import './style.css'

export const app = new Spiceflow()
  .use(async ({ request }, next) => {
    const response = await next()
    const policy = edgeCacheControl(request, response)
    if (policy) {
      response.headers.set('vercel-cdn-cache-control', policy)
      response.headers.set('cache-control', 'public, max-age=0, must-revalidate')
      response.headers.append('vary', 'Accept, Cookie, X-Spiceflow-Deployment-Id')
    }
    return response
  })
  .use(docs)

// Listen only when run directly: the Vercel function imports this module.
const script = process.argv[1]
if (script && realpathSync(script) === fileURLToPath(import.meta.url)) {
  app.listen(Number(process.env.PORT || 3000))
}
