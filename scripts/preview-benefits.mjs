// Loopback-only synthetic browser harness; never imports the production Worker.
import {createServer} from 'node:http';
import {readFile as readText} from 'node:fs/promises';
import {createBenefitsAPI} from '../src/benefits/api.js';
import {NOW, OWNER, snapshot} from '../test/fixtures/benefits.mjs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

export function createPreviewServer({readFile = readText} = {}) {
 const route = createBenefitsAPI({enabled: true, loadSnapshot: async () => snapshot(), now: () => NOW});
 const files = new Map([
  ['/benefits.js', new URL('../public/benefits.js', import.meta.url)],
  ['/style.css', new URL('../public/style.css', import.meta.url)]
 ]);
 return createServer(async (incoming, outgoing) => {
  try {
   const url = new URL(incoming.url, 'http://127.0.0.1');
   let response;
   if (url.pathname === '/') {
    response = new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic benefits preview</title><link rel="stylesheet" href="/style.css"></head><body><main class="app-shell"><h1>Synthetic local benefits preview</h1><p>No real accounts, credentials, stored confirmations, or notifications.</p><section id="view-advanced"></section></main><script src="/benefits.js"></script></body></html>', {headers: {'content-type': 'text/html'}});
   } else if (files.has(url.pathname)) {
    response = new Response(await readFile(files.get(url.pathname)), {headers: {
     'content-type': url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript'
    }});
   } else if (url.pathname === '/api/me') response = Response.json(OWNER);
   else {
    const chunks = [];
    let size = 0;
    for await (const chunk of incoming) {
     size += chunk.length;
     if (size > 2048) { outgoing.writeHead(413); outgoing.end(); return; }
     chunks.push(chunk);
    }
    response = await route(new Request('http://' + incoming.headers.host + incoming.url, {
     method: incoming.method, headers: incoming.headers,
     body: incoming.method === 'POST' ? Buffer.concat(chunks) : undefined
    }), OWNER);
   }
   outgoing.writeHead(response.status, {...Object.fromEntries(response.headers), 'cache-control': 'no-store'});
   outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
   outgoing.writeHead(500, {'content-type': 'text/plain'});
   outgoing.end('Synthetic preview failed');
  }
 });
}

export function startPreviewServer(server = createPreviewServer()) {
 server.listen(0, '127.0.0.1', () => console.log('Synthetic preview: http://127.0.0.1:' + server.address().port));
 return server;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) startPreviewServer();
