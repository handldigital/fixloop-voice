import type { IncomingMessage, ServerResponse } from 'node:http';

export function probe(req: IncomingMessage, res: ServerResponse, configured: boolean) {
  if ((req.method !== 'GET' && req.method !== 'HEAD') ||
      (req.url !== '/health' && req.url !== '/ready')) return false;
  const ok = req.url === '/health' || configured;
  res.writeHead(ok ? 200 : 503, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
  res.end(JSON.stringify({status: ok ? 'ok' : 'unavailable'}));
  return true;
}
