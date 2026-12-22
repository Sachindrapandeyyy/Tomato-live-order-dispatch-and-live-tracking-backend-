import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Api } from './http.js';

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Tomato · Dispatch API</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/docs/static/swagger-ui.css">
<style>
body {margin:0; background:#fafafa; color:#171d29; font:16px system-ui,sans-serif}
nav {background:#17202c; color:white}
header {max-width:1420px;margin:auto;padding:17px 20px;display:flex;align-items:center;gap:18px}
strong {font-size:22px;letter-spacing:-1px}
strong:before {content:"";display:inline-block;width:15px;height:15px;border-radius:50%;background:#ff5843;margin-right:8px}
header a {color:#fafafa;font-size:14px;text-underline-offset:4px}
header a:first-of-type {margin-left:auto}
.swagger-ui .info {margin:32px 0}
</style>
</head>
<body>
<nav><header><strong>Tomato</strong><a href="/docs/json">OpenAPI JSON</a><a href="/health/ready">Readiness</a></header></nav>
<main id="swagger-ui"></main>
<script src="/docs/static/swagger-ui-bundle.js"></script>
<script src="/docs/init.js"></script>
</body>
</html>`;

const init = `SwaggerUIBundle({
  url: "/docs/json", dom_id: "#swagger-ui", deepLinking: true,
  validatorUrl: null, displayRequestDuration: true, defaultModelsExpandDepth: -1
});`;

export function docs(api: Api) {
  const hidden = { schema: { hide: true } };
  api.get('/docs', hidden, async (_req, reply) =>
    reply
      .header(
        'content-security-policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      )
      .type('text/html; charset=utf-8')
      .send(html),
  );
  api.get('/docs/', hidden, async (_req, reply) => reply.redirect('/docs'));
  api.get('/docs/json', hidden, async () => api.swagger());
  api.get('/docs/yaml', hidden, async (_req, reply) =>
    reply.type('application/yaml').send(api.swagger({ yaml: true })),
  );
  api.get('/docs/init.js', hidden, async (_req, reply) =>
    reply.type('application/javascript').send(init),
  );

  // Ship only the browser bundle and stylesheet, with no runtime module loader
  // or user-controlled filesystem paths.
  for (const [name, mime] of [
    ['swagger-ui.css', 'text/css'],
    ['swagger-ui-bundle.js', 'application/javascript'],
    ['swagger-ui-bundle.js.LICENSE.txt', 'text/plain'],
    ['LICENSE', 'text/plain'],
    ['NOTICE', 'text/plain'],
  ] as const) {
    api.get(`/docs/static/${name}`, hidden, async (_req, reply) => {
      const content = await readFile(resolve('node_modules/swagger-ui-dist', name));
      return reply.type(mime).header('cache-control', 'public, max-age=3600').send(content);
    });
  }
}
