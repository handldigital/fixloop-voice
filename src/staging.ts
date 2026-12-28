import { createServer } from 'node:http';
import { Service, openAI } from './service.js';
import { Store } from './store.js';
import { voice } from './voice.js';
import { probe } from './probe.js';

// This entrypoint never mounts the local operator UI or its session APIs.
const { PUBLIC_BASE_URL: origin, TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token,
  VOICE_AI: mode, OPENAI_API_KEY: key, OPENAI_MODEL: model } = process.env;
const port = Number(process.env.PORT || 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT.');
const store = new Store(process.env.DATABASE_PATH || ':memory:');
function listener() {
  if (origin && account && token && (mode === 'deterministic' || (mode === 'openai' && key))) {
    const classifier = mode === 'openai' ? openAI(key!, model || undefined) : undefined;
    return voice(new Service(store, classifier), {origin, account, token});
  }
  console.warn('Voice configuration incomplete. Only health checks are enabled.');
  return createServer((req, res) => {
    if (probe(req, res, false)) return;
    if (req.url === '/twilio/voice' || req.url === '/twilio/relay') {
      res.writeHead(503).end();
    } else res.writeHead(404).end();
  }).on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
  });
}
const server = listener();
server.listen(port, '0.0.0.0', () => console.log('Staging listener on port ' + port));
function stop() {
  server.close(() => {store.close(); process.exit(0);});
  setTimeout(() => process.exit(0), 15000).unref();
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
