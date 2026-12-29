// Run after npm run build. Spawn only the compiled service and pass a fresh, synthetic environment.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import twilio from 'twilio';
import { WebSocket } from 'ws';
import { passwordHash } from '../src/owner.js';
import type { State } from '../src/domain.js';

const host = 'test.example';
const origin = 'https://' + host;
const account = 'AC' + randomBytes(16).toString('hex');
const callSid = 'CA' + randomBytes(16).toString('hex');
const token = randomBytes(32).toString('hex');
const username = 'reviewer';
const password = randomBytes(24).toString('base64url');
const voice = {
  TWILIO_ACCOUNT_SID:account, TWILIO_AUTH_TOKEN:token,
  PUBLIC_BASE_URL:origin, VOICE_AI:'deterministic'
};
const calls = '/api/owner/calls';
type Session = {cookie:string; csrf:string};
type Call = {state:State; reviewer:string|null; endedAt:string|null; simulated:boolean};

function client(port:number) {
  // Model the trusted HTTPS proxy. The transport never leaves this machine.
  function check(path:string, status:number, body?:string, headers:Record<string,string> = {}) {
    const method = body === undefined ? 'GET' : 'POST';
    return new Promise<{text:string;cookie:string}>((resolve,reject) => {
      const req = request({
        hostname:'127.0.0.1', port, path, method, agent:false, signal:AbortSignal.timeout(8000),
        headers:{host, origin, 'content-type':'application/json', ...headers}
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data',chunk => {text += chunk;});
        res.on('error',reject);
        res.on('end',() => {
          if (res.statusCode !== status)
            return reject(new Error(method+' '+path+' returned '+res.statusCode+', expected '+status));
          resolve({text,cookie:res.headers['set-cookie']?.[0] || ''});
        });
      });
      req.on('error',reject);
      req.end(body);
    });
  }
  async function login() {
    const response = await check('/api/owner/login',200,JSON.stringify({username,password}));
    const {owner, csrf} = JSON.parse(response.text);
    assert.equal(owner,username);
    assert.ok(csrf && response.cookie.startsWith('__Host-fixloop='));
    for (const flag of ['HttpOnly','SameSite=Strict','Secure']) assert.ok(response.cookie.includes(flag));
    return {cookie:response.cookie.split(';')[0]!,csrf};
  }
  async function detail(id:string, auth:Session):Promise<Call> {
    const response = await check(calls+'/'+id,200,undefined,{cookie:auth.cookie});
    return JSON.parse(response.text);
  }
  async function dial(beforeDisconnect?:(socket:WebSocket)=>Promise<void>) {
    const form = {AccountSid:account, CallSid:callSid};
    const data = new URLSearchParams(form).toString();
    const path = '/twilio/voice';
    const post = (signature:string, status:number) => check(path,status,data,{
      'content-type':'application/x-www-form-urlencoded', 'x-twilio-signature':signature
    });
    await post('invalid',403);
    const {text} = await post(twilio.getExpectedTwilioSignature(token,origin+path,form),200);
    const relay = 'wss://'+host+'/twilio/relay';
    assert.ok(text.includes('url="'+relay+'"'));
    const ticket = text.match(/name="ticket" value="([^"]+)"/)?.[1];
    assert.ok(ticket);
    const socket = new WebSocket('ws://127.0.0.1:'+port+'/twilio/relay',{
      handshakeTimeout:5000,headers:{host,'x-twilio-signature':twilio.getExpectedTwilioSignature(token,relay,{})}
    });
    const signal = AbortSignal.timeout(10000);
    const send = (m:object) => socket.send(JSON.stringify(m));
    try {
      await once(socket,'open',{signal});
      send({type:'setup',accountSid:account,callSid,customParameters:{ticket}});
      async function say(voicePrompt:string,pattern:RegExp) {
        send({type:'prompt',last:true,voicePrompt});
        const [frame] = await once(socket,'message',{signal});
        const reply = JSON.parse(frame.toString());
        assert.equal(reply.type,'text');
        assert.equal(reply.last,true);
        assert.match(reply.token,pattern);
      }
      await say('The quote is $180.',/180/);
      send({type:'interrupt'});
      await say('Actually, make that $280.',/280/);
      await say('Yes, I confirm $280.',/review.*280/i);
      await beforeDisconnect?.(socket);
      socket.close();
      await once(socket,'close',{signal});
    } finally { socket.terminate(); }
  }
  return {check,login,detail,dial};
}

async function run(env:Record<string,string>, verify:(api:ReturnType<typeof client>)=>Promise<void>) {
  const entry = fileURLToPath(new URL('../dist/staging.js',import.meta.url));
  const child = spawn(process.execPath,[entry],{
    env:{ ...env, LISTEN_HOST:'127.0.0.1', PORT:'0' }, stdio:['ignore','pipe','inherit']
  });
  const exited = once(child,'exit');
  const log = createInterface({input:child.stdout});
  try {
    const [line] = await once(log,'line',{signal:AbortSignal.timeout(10000)});
    const port = Number(/^Staging listener on port (\d+)$/.exec(line)?.[1]);
    assert.ok(port > 0 && port <= 65535,'Use a fresh build with local ephemeral port support.');
    const api = client(port);
    await api.check('/health',200);
    for (const path of ['/','/app.js','/.env','/api/session','/api/session?live=1']) await api.check(path,404);
    for (const path of ['/api/reset','/api/turn','/api/decision']) await api.check(path,404,'{}');
    await verify(api);
  } finally {
    log.close();
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'),5000);
    try { assert.equal((await exited)[0],0,'Staging process did not stop cleanly.'); }
    finally { clearTimeout(force); }
  }
}

// The optional storage integration accepts only a local port. It cannot
// inherit real AWS credentials or use a table selected by the operator.
const localPort=process.argv[2];
const fixtures:string[]=[];
let cleanup:(()=>Promise<void>)|undefined;
let storage=(name:string):Promise<Record<string,string>>=>Promise.resolve({DATABASE_PATH:join(temp,name+'.sqlite')});
const temp = await mkdtemp(join(tmpdir(),'fixloop-check-'));
if(localPort!==undefined){
  assert.ok(/^\d{1,5}$/.test(localPort)&&Number(localPort)>0&&Number(localPort)<=65535);
  const endpoint='http://127.0.0.1:'+localPort;
  const {DynamoDBClient,CreateTableCommand,DeleteTableCommand}=await import('@aws-sdk/client-dynamodb');
  const db=new DynamoDBClient({region:'us-east-1',endpoint,credentials:{accessKeyId:'local',secretAccessKey:'synthetic'},maxAttempts:1});
  storage=async(name:string)=>{
    const table='voice-'+name+'-'+randomUUID();
    await db.send(new CreateTableCommand({TableName:table,BillingMode:'PAY_PER_REQUEST',
      AttributeDefinitions:[{AttributeName:'pk',AttributeType:'S'},{AttributeName:'sk',AttributeType:'S'}],
      KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}]}));
    fixtures.push(table);
    return {DYNAMODB_TABLE:table,AWS_ENDPOINT_URL_DYNAMODB:endpoint,AWS_REGION:'us-east-1',
      AWS_ACCESS_KEY_ID:'local',AWS_SECRET_ACCESS_KEY:'synthetic',AWS_EC2_METADATA_DISABLED:'true'};
  };
  cleanup=async()=>{
    try{for(const TableName of fixtures)await db.send(new DeleteTableCommand({TableName}));}
    finally{db.destroy();}
  };
}

try {
  await run({},async ({check}) => {
    await check('/ready',503);
    await check('/twilio/voice',503,'');
    await check('/owner/',404);
    await check(calls,404);
  });
  await run(voice,async ({check}) => {
    await check('/ready',200);
    await check('/owner/',404);
    await check(calls,404);
  });
  console.log('PASS disabled routes, voice-only configuration and local simulation isolation');
  await run(voice,async ({check})=>{
    await check('/judge',404);
    await check('/twilio/judge',404,'');
    await check('/api/judge/pair',404,'{}');
  });
  await run({...voice,FIXLOOP_JUDGE:'true',TRUSTED_PROXY_IPS:'127.0.0.1'},async ({check})=>{
    assert.match((await check('/judge',200)).text,/Enter your review code/);
    for(const asset of ['/judge.js','/judge.css','/judge-logo.svg']) await check(asset,200);
    await check('/api/judge/pair',403,JSON.stringify({code:'00000000'}));
    await check('/owner/',404);
    const path='/twilio/judge';
    const form={AccountSid:account, CallSid:callSid};
    const data=new URLSearchParams(form).toString();
    const type={'content-type':'application/x-www-form-urlencoded'};
    await check(path,403,data,type);
    const signed={'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin+path,form)};
    const {text}=await check(path,200,data,{...type,...signed});
    assert.match(text,/name="judge"/);
    assert.ok(text.includes('wss://'+host+'/twilio/relay'));
  });
  console.log('PASS opt-in judge assets, disabled paths, pairing guard and signed judge webhook');

  const env = {...voice,OWNER_USERNAME:username, OWNER_PASSWORD_HASH:await passwordHash(password),
    ...await storage('calls')};
  let id = '';
  let priorCookie = '';
  await run(env,async ({check,login,dial,detail}) => {
    await check('/ready',200);
    assert.match((await check('/owner/',200)).text,/FixLoop Voice/);
    for (const file of ['app.js','style.css','logo.svg']) await check('/owner/'+file,200);
    await check(calls,401);
    const auth = await login();
    priorCookie = auth.cookie;
    await dial();
    const queue = JSON.parse((await check(calls,200,undefined,{cookie:auth.cookie})).text).calls;
    assert.equal(queue.length,1);
    assert.equal(queue[0].originalCents,18000);
    id = queue[0].id;
    const call = await detail(id,auth);
    assert.equal(call.simulated,false);
    assert.equal(call.state.status,'pending');
    assert.equal(call.state.amountCents,28000);
  });
  console.log('PASS signed inbound webhook, interrupted quote and authenticated review queue');

  await run(env,async ({check,login,detail}) => {
    await check(calls,401,undefined,{cookie:priorCookie});
    const auth = await login();
    const call = await detail(id,auth);
    assert.ok(call.endedAt);
    assert.equal(call.state.status,'pending');
    const path = calls+'/'+id+'/decision';
    const action = {decision:'approve',amountCents:28000,version:call.state.version,requestId:randomUUID()};
    const headers = {cookie:auth.cookie,'x-csrf-token':auth.csrf};
    await check(path,401,JSON.stringify(action));
    await check(path,403,JSON.stringify(action),{cookie:auth.cookie});
    await check(path,409,JSON.stringify({...action,version:1,amountCents:18000}),headers);
    await check(path,409,JSON.stringify({...action,amountCents:18000}),headers);
    await check(path,200,JSON.stringify(action),headers);
    await check(path,200,JSON.stringify(action),headers);
    await check(path,409,JSON.stringify({...action,decision:'decline'}),headers);
    await check('/api/owner/logout',200,'{}',headers);
    await check(calls,401,undefined,{cookie:auth.cookie});
  });
  await run(env,async ({login,detail}) => {
    const call = await detail(id,await login());
    assert.equal(call.state.status,'approved');
    assert.equal(call.reviewer,username);
    const audit = call.state.events.filter(e => ['quoted','corrected','confirmed','approved'].includes(e.type));
    assert.deepEqual(audit.map(e => [e.type,e.amountCents]),[
      ['quoted',18000],['corrected',28000],['confirmed',28000],['approved',28000]
    ]);
    assert.equal(audit.at(-1)?.actor,'owner');
  });
  console.log('PASS stale and duplicate decisions, session isolation and durable approval audit after restarts');

  // A browser can retain an approval form while speech recognition loses
  // the end of a new utterance. Exercise the actual signed WS and owner API.
  const withdrawn={...env,...await storage('withdrawn')};
  let withdrawnId='',oldVersion=0;
  await run(withdrawn,async ({check,login,dial,detail})=>{
    const auth=await login();
    const headers={cookie:auth.cookie,'x-csrf-token':auth.csrf};
    const approve=()=>check(calls+'/'+withdrawnId+'/decision',409,JSON.stringify({
      decision:'approve',amountCents:28000,version:oldVersion,requestId:randomUUID()
    }),headers);
    await dial(async socket=>{
      const queue=JSON.parse((await check(calls,200,undefined,headers)).text).calls;
      assert.equal(queue.length,1);
      withdrawnId=queue[0].id;
      const current=await detail(withdrawnId,auth);
      assert.equal(current.state.status,'pending');
      oldVersion=current.state.version;
      socket.send(JSON.stringify({type:'prompt',last:false,voicePrompt:'Withdraw that quote'}));
      const processed=once(socket,'pong',{signal:AbortSignal.timeout(3000)});
      socket.ping();
      await processed;
      await approve();
    });
    await approve();
  });
  await run(withdrawn,async ({check,login,detail})=>{
    const auth=await login();
    const {state}=await detail(withdrawnId,auth);
    assert.equal(state.amountCents,null);
    assert.ok(state.version>oldVersion);
    await check(calls+'/'+withdrawnId+'/decision',409,JSON.stringify({
      decision:'approve',amountCents:28000,version:oldVersion,requestId:randomUUID()
    }),{cookie:auth.cookie,'x-csrf-token':auth.csrf});
  });
  console.log('PASS owner API rejects a withdrawn price during speech, after hangup and after restart');

  // Private configuration compatibility. Only read capabilities and reject
  // browser dialing. No callback request, provider connection or real key.
  const privateEnv={...voice,OWNER_USERNAME:username,OWNER_PASSWORD:password,
    ...await storage('owner')};
  await run(privateEnv,async ({check,login})=>{
    const {cookie}=await login();
    const state=await check('/api/owner/repairs',200,undefined,{cookie});
    assert.equal(JSON.parse(state.text).enabled,false);
    await check('/twilio/owner-voice',404,'');
  });
  const app='AP'+randomBytes(16).toString('hex');
  await run({...privateEnv,FIXLOOP_CALLBACKS:'true',FIXLOOP_TEST_CONSENT:'true',
    TWILIO_VOICE_FROM:'+12025550123',FIXLOOP_TEST_TO:'+91'+'7'.repeat(10),
    FIXLOOP_MONITOR:'true',TWILIO_API_KEY_SID:'SK'+randomBytes(16).toString('hex'),
    TWILIO_API_KEY_SECRET:randomBytes(32).toString('hex'),TWILIO_TWIML_APP_SID:app},async ({check,login})=>{
    const {cookie}=await login();
    const state=JSON.parse((await check('/api/owner/repairs',200,undefined,{cookie})).text);
    assert.equal(state.enabled,true);
    assert.equal(state.monitorEnabled,true);
    assert.equal(state.cases.length,0);
    const path='/twilio/owner-voice';
    const form={AccountSid:account,CallSid:callSid,ApplicationSid:app,To:'client:other'};
    const body=new URLSearchParams(form).toString();
    const headers={'content-type':'application/x-www-form-urlencoded'};
    await check(path,403,body,headers);
    const xml=(await check(path,200,body,{...headers,
      'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin+path,form)})).text;
    assert.match(xml,/<Reject/);
    assert.doesNotMatch(xml,/Dial|Connect|Stream|client:other/);
  });
  console.log('PASS synthetic owner login, callback configuration and signed SDK dial rejection');
} finally {
  await rm(temp,{recursive:true,force:true});
  await cleanup?.();
}
