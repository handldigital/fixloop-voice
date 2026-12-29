import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { Fault } from './domain.js';
import { ownerRoutes, type Credentials } from './owner.js';
import type { Service } from './service.js';

export async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw new Fault('Request too large.',413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export function fail(res: ServerResponse, err: unknown) {
  const error = err instanceof Fault ? err : new Fault('Internal error.',500);
  res.writeHead(error.status, {'Content-Type':'application/json'}).end(JSON.stringify({error:error.message}));
}
const files = new Map([
  ['/index.html','text/html; charset=utf-8'], ['/app.js','text/javascript'],
  ['/style.css','text/css'], ['/logo.svg','image/svg+xml']
]);
export function browser(service: Service, credentials?:Credentials) {
  const owner=ownerRoutes(service,credentials);
  const db = service.store;
  return createServer(async (req,res) => {
    try {
      const host = req.headers.host;
      const local = ['localhost','127.0.0.1'].some(h => host === h + ':' + req.socket.localPort);
      if (!local || req.headers.forwarded || req.headers['x-forwarded-for'] ||
          (req.headers.origin && req.headers.origin !== 'http://' + host))
        throw new Fault('Local demo only.',403);
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
      res.setHeader('X-Content-Type-Options','nosniff');
      const url = new URL(req.url!, 'http://' + host);
      if (credentials && await db.evidence.public(req,res)) return;
      if (/^\/(?:api\/)?owner(?:[/?]|$)/.test(req.url || '')) return await owner(req,res);
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      const mime = files.get(path);
      if (req.method === 'GET' && mime) {
        const contents = await readFile(new URL('../public' + path,import.meta.url));
        res.writeHead(200,{'Content-Type':mime}).end(contents);
        return;
      }
      if (url.searchParams.has('live')) throw new Fault('Use the private owner console.',401);
      const name = 'fl_demo';
      let id = req.headers.cookie?.split(/; */).find(c => c.startsWith(name+'='))?.slice(name.length+1);
      function send(session: ReturnType<typeof db.read>) {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': name + '=' + session.state.id + '; HttpOnly; Path=/api; SameSite=Strict'
        }).end(JSON.stringify(session));
      }
      if (req.method === 'GET' && path === '/api/session') {
        if (id) {
          try { db.read(id,false); } catch { id = undefined; }
        }
        return send(db.read(id || db.create(),false));
      }
      if (req.method !== 'POST') throw new Fault('Route not found.',404);
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Fault('Expected JSON.',415);
      const data = JSON.parse(await body(req));
      if (path === '/api/reset') return send(db.read(db.create()));
      if (!id) throw new Fault('Missing session.',401);
      const session = db.read(id,false);
      if (typeof data?.requestId !== 'string') throw new Fault('Missing request ID.');
      if (path === '/api/turn' && typeof data.text === 'string')
        return send(await service.speech(id,data.requestId,data.text));
      if (path === '/api/decision') {
        if (req.headers.authorization !== 'Bearer ' + session.ownerToken) throw new Fault('Owner token required.',403);
        return send(service.decision(id,data.requestId,data.version,data.decision));
      }
      throw new Fault('Invalid action.',400);
    } catch(err) { fail(res, err instanceof SyntaxError ? new Fault('Invalid JSON.') : err); }
  });
}
