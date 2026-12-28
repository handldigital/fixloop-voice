// Explicit opt-in. Load only the project-local key, never a shell or production credential.
import { readFileSync,statSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { openAI, Service } from '../src/service.js';
import { Store } from '../src/store.js';
const file = new URL('../.env',import.meta.url);
if (!process.argv.includes('--live')) throw new Error('One external request requires explicit --live opt-in.');
if (process.platform !== 'win32' && (statSync(file).mode & 0o077)) throw new Error('Make .env private before testing.');
const env = parseEnv(readFileSync(file,'utf8'));
if (!env.OPENAI_API_KEY?.trim()) throw new Error('Set the local project key in .env before testing.');
const store = new Store();
try {
  const svc = new Service(store,openAI(env.OPENAI_API_KEY.trim(),env.OPENAI_MODEL || undefined));
  const id = store.create();
  const result = await svc.speech(id,'check','The total is $280 including parts and labor.');
  if (result.state.status !== 'confirming' || result.state.amountCents !== 28000) {
    console.error('The quote did not pass classification. Check model access, permissions, spend limit and connectivity.');
    process.exitCode=1;
  } else {
    const confirmed = await svc.speech(id,'confirmation','Yes, I confirm $280.');
    if (confirmed.state.status !== 'pending') throw new Error('Confirmation failed.');
    console.log('Synthetic quote accepted and pending owner review. No call or dispatch.');
  }
} finally { store.close(); }
