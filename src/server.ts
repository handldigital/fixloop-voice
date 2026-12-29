import {proposalModel} from './proposals.js';
import { configureCallbacks } from './callback.js';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { browser } from './http.js';
import { Service, scopeModel } from './service.js';
import { Store } from './store.js';

import { config } from './owner.js';

process.umask(0o077);
const env = process.env;
const local = !env.OWNER_USERNAME && !env.OWNER_PASSWORD_HASH && existsSync('.data/owner.json')
  ? JSON.parse(readFileSync('.data/owner.json','utf8')) : undefined;
const credentials=config(env.OWNER_USERNAME ?? local?.username,env.OWNER_PASSWORD_HASH ?? local?.hash);
const file = env.DATABASE_PATH || '.data/fixloop.sqlite';
if (env.VOICE_AI === 'openai' && !env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required in openai mode.');
mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
const store = new Store(file,credentials?.username);
store.recoverCalls();
const propose=env.VOICE_AI==='openai'?proposalModel(env.OPENAI_API_KEY!,env.OPENAI_MODEL):undefined;
const scope=propose&&env.OWNER_AI_SUMMARY==='true'?scopeModel(env.OPENAI_API_KEY!,env.OPENAI_MODEL):undefined;
const service=new Service(store,undefined,scope,propose);
const port = Number(env.PORT || 4310);
browser(service,credentials).listen(port,'127.0.0.1', () => console.log('FixLoop demo http://127.0.0.1:' + port));
if (env.PUBLIC_BASE_URL && env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN &&
    (env.VOICE_AI === 'openai' || env.VOICE_AI === 'deterministic')) {
  const { voice } = await import('./voice.js');
  if(credentials) configureCallbacks(store.repairs,env,new URL(env.PUBLIC_BASE_URL).origin,env.TWILIO_ACCOUNT_SID,env.TWILIO_AUTH_TOKEN);
  const voicePort = Number(env.VOICE_PORT || 4311);
  voice(service, { origin: env.PUBLIC_BASE_URL, account: env.TWILIO_ACCOUNT_SID, token: env.TWILIO_AUTH_TOKEN, judge:env.FIXLOOP_JUDGE==='true', trustedProxies:env.TRUSTED_PROXY_IPS?.split(',') })
    .listen(voicePort,'127.0.0.1', () => console.log('Twilio listener on loopback port ' + voicePort));
}
