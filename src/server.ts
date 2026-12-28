import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { browser } from './http.js';
import { Service, openAI } from './service.js';
import { Store } from './store.js';

const env = process.env;
const file = env.DATABASE_PATH || '.data/fixloop.sqlite';
if (env.VOICE_AI === 'openai' && !env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required in openai mode.');
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
const store = new Store(file);
const service = new Service(store, env.VOICE_AI === 'openai' ? openAI(env.OPENAI_API_KEY!,env.OPENAI_MODEL || undefined) : undefined);
const port = Number(env.PORT || 4310);
browser(service).listen(port,'127.0.0.1', () => console.log('FixLoop demo http://127.0.0.1:' + port));
if (env.PUBLIC_BASE_URL && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN &&
    (env.VOICE_AI === 'openai' || env.VOICE_AI === 'deterministic')) {
  const { voice } = await import('./voice.js');
  const voicePort = Number(env.VOICE_PORT || 4311);
  voice(service, { origin: env.PUBLIC_BASE_URL, account: env.TWILIO_ACCOUNT_SID, token: env.TWILIO_AUTH_TOKEN })
    .listen(voicePort,'127.0.0.1', () => console.log('Twilio listener on loopback port ' + voicePort));
}
