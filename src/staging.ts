import {DynamoDBClient} from '@aws-sdk/client-dynamodb';
import {DynamoDBDocumentClient} from '@aws-sdk/lib-dynamodb';
import {Dynamo} from './dynamo.js';
import {proposalModel} from './proposals.js';
import { Monitor } from './monitor.js';
import { configureCallbacks } from './callback.js';
import { createServer } from 'node:http';
import { Service, scopeModel } from './service.js';
import { Store } from './store.js';
import { voice } from './voice.js';
import { probe } from './probe.js';

import { config, ownerRoutes, passwordHash } from './owner.js';

// The local simulation and its session APIs are never mounted here.
process.umask(0o077);
// An ECS-injected test password is converted once to the same scrypt
// verifier used by pre-hashed installations. Never persist the password.
async function ownerCredentials(){
  const {OWNER_USERNAME:username,OWNER_PASSWORD_HASH:hash,OWNER_PASSWORD:password}=process.env;
  delete process.env.OWNER_PASSWORD;
  if(password===undefined)return config(username,hash);
  if(hash!==undefined)throw new Error('Configure only one owner password source.');
  return config(username,await passwordHash(password));
}
const credentials=await ownerCredentials();
const table=process.env.DYNAMODB_TABLE;
if(process.env.ECS_CONTAINER_METADATA_URI_V4&&!table)throw new Error('ECS requires DYNAMODB_TABLE.');
if(table&&process.env.DATABASE_PATH)throw new Error('Choose one storage backend.');
if (credentials && !table && !process.env.DATABASE_PATH?.startsWith('/'))
  throw new Error('The owner console requires DATABASE_PATH on a writable persistent volume.');
const { PUBLIC_BASE_URL: origin, TWILIO_ACCOUNT_SID: account, TWILIO_AUTH_TOKEN: token,
  VOICE_AI: mode, OPENAI_API_KEY: key, OPENAI_MODEL: model } = process.env;
const local = process.env.LISTEN_HOST==='127.0.0.1';
const port = Number(process.env.PORT || 8080);
if (!Number.isInteger(port) || port < (local ? 0 : 1) || port > 65535) throw new Error('Invalid PORT.');
// Default SDK provider chain uses the ECS task role. Never inject user keys.
const client=table?new DynamoDBClient({region:process.env.AWS_REGION||'us-east-1',maxAttempts:3}):undefined;
const database=table&&client?await Dynamo.open(DynamoDBDocumentClient.from(client),table)
  :process.env.DATABASE_PATH||':memory:';
const store=new Store(database,credentials?.username);
store.recoverCalls();
await store.flush();
function listener() {
  if (origin && account && token && (mode === 'deterministic' || (mode === 'openai' && key))) {
    const propose = mode === 'openai' ? proposalModel(key!, model) : undefined;
    const scope = propose && process.env.OWNER_AI_SUMMARY==='true' ? scopeModel(key!,model) : undefined;
    const service = new Service(store,undefined,scope,propose);
    if (credentials) configureCallbacks(store.repairs,process.env,new URL(origin).origin,account,token);
    if(process.env.FIXLOOP_MONITOR==='true') {
      const {TWILIO_API_KEY_SID:sid,TWILIO_API_KEY_SECRET:secret,TWILIO_TWIML_APP_SID:dedicated,TWILIO_DENY_APP_SID:legacy}=process.env;
      if(dedicated&&legacy&&dedicated!==legacy)throw new Error('Conflicting Voice SDK applications.');
      const app=dedicated??legacy;
      if(!credentials||process.env.FIXLOOP_CALLBACKS!=='true'||!sid||!secret||!app||!/^AP[a-f0-9]{32}$/i.test(app))
        throw new Error('Supervision requires private test callbacks, owner access and Voice SDK configuration.');
      store.repairs.monitor=new Monitor(account,sid,secret,credentials.username,app);
    }
    const proxies=process.env.TRUSTED_PROXY_IPS?.split(',').filter(ip=>ip.trim())??[];
    const owner = credentials ? ownerRoutes(service,credentials,new URL(origin).origin,Date.now,proxies) : undefined;
    return voice(service, {origin, account, token, owner,judge:process.env.FIXLOOP_JUDGE==='true',trustedProxies:proxies,practice:process.env.FIXLOOP_PRACTICE==='true',monitorSession:owner?.monitorSession,ownerActivity:owner?.activity});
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
// Aggregate operational telemetry only. Health checks and UI polling are not activity.
function heartbeat(){
  if(!store.healthy){console.error('Storage unavailable. Keep the task out of rotation.');return;}
  store.evidence.purge();
  if('activity' in server&&typeof server.activity==='function')console.info(JSON.stringify({event:'voice_activity',...server.activity()}));
}
const heartbeatTimer=setInterval(heartbeat,60_000);
heartbeatTimer.unref();
server.listen(port, local ? '127.0.0.1' : '0.0.0.0', () => {
  const address=server.address();
  if (address && typeof address!=='string') console.log('Staging listener on port '+address.port);
});
function stop() {
  if ('drain' in server && typeof server.drain === 'function') server.drain();
  clearInterval(heartbeatTimer);
  server.close(() => {
    void store.flush().then(()=>{store.close();client?.destroy();process.exit(0);},()=>process.exit(1));
  });
  setTimeout(() => process.exit(0), 15000).unref();
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);
