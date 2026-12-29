import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {WebSocket} from 'ws';
import twilio from 'twilio';
import {Service} from '../src/service.js';
import {ownerRoutes,passwordHash} from '../src/owner.js';
import {Store} from '../src/store.js';
import {voice} from '../src/voice.js';
import {repairWebhook} from '../src/callback.js';

const random=()=>randomBytes(16).toString('hex');
async function listen(t:TestContext,server:ReturnType<typeof createServer>,store:Store){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  assert.ok(addr&&typeof addr!=='string');
  t.after(async()=>{
    if('drain' in server&&typeof server.drain==='function')server.drain();
    await new Promise<void>(done=>server.close(()=>done()));
    store.close();
  });
  return 'http://127.0.0.1:'+addr.port;
}
test('login throttling isolates clients only behind an explicitly trusted last hop',async t=>{
  const password=random();
  const credentials={username:'owner',hash:await passwordHash(password)};
  for(const trusted of [false,true]){
    const store=new Store();
    let now=1000000;
    const routes=ownerRoutes(new Service(store),credentials,undefined,()=>now,trusted?['127.0.0.1']:[]);
    const base=await listen(t,createServer(routes),store);
    async function login(forwarded:string,secret:unknown){
      const response=await fetch(base+'/api/owner/login',{method:'POST',
        headers:{origin:base,'content-type':'application/json','x-forwarded-for':forwarded},
        body:JSON.stringify({username:'owner',password:secret})});
      await response.text();
      return response.status;
    }
    for(let i=0;i<8;i++) assert.equal(await login('192.0.2.'+i+', 192.0.2.12',trusted||i===0?'wrong':null),401);
    assert.equal(await login('192.0.2.66, 192.0.2.12',password),429);
    assert.equal(await login('192.0.2.99',password),trusted?200:429);
    assert.equal(await login('192.0.2.12',password),429);
    now+=60001;
    assert.equal(await login('192.0.2.12',password),200);
  }
});
async function harness(t:TestContext){
  const store=new Store(':memory:','owner');
  const origin='https://voice.example.invalid',account='AC'+random(),token=random();
  const server=voice(new Service(store),{origin,account,token,practice:true});
  const base=await listen(t,server,store);
  // Client close can precede the server's close handler.
  const firstReleased=new Promise<void>(done=>server.once('upgrade',(_req,socket)=>socket.once('close',()=>done())));
  async function invite(sid:string,practice=false){
    const path=practice?'/twilio/practice':'/twilio/voice';
    const form={CallSid:sid,AccountSid:account};
    const response=await fetch(base+path,{method:'POST',body:new URLSearchParams(form),
      headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin+path,form)}});
    const xml=await response.text();
    return {status:response.status,xml};
  }
  async function connect(sid:string,xml:string){
    const path='/twilio/relay';
    const ws=new WebSocket(base.replace('http:','ws:')+path,{headers:{
      'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin.replace('https:','wss:')+path,{})}});
    await once(ws,'open');
    const ticket=xml.match(/name="(practice|ticket)" value="([^"]+)"/);
    assert.ok(ticket);
    ws.send(JSON.stringify({type:'setup',accountSid:account,callSid:sid,customParameters:{[ticket[1]!]:ticket[2]}}));
    return ws;
  }
  return {store,invite,connect,firstReleased};
}
test('100 signed inbound requests share a rolling budget and retries do not consume another slot',async t=>{
  const {invite}=await harness(t);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const sid='CA'+random();
  const first=await invite(sid);
  assert.equal(first.status,200);
  const statuses=[200];
  for(let i=1;i<100;i++) statuses.push((await invite('CA'+random(),i%2===1)).status);
  assert.equal(statuses.filter(s=>s===200).length,20);
  assert.equal(statuses.filter(s=>s===429).length,80);
  assert.deepEqual(await invite(sid),first);
  now+=60001;
  assert.equal((await invite('CA'+random())).status,200);
});
test('eight concurrent inbound relays block a pre-issued ninth ticket and release on close',async t=>{
  const {invite,connect,firstReleased}=await harness(t);
  const sockets:WebSocket[]=[];
  const spare='CA'+random(),ticket=await invite(spare);
  for(let i=0;i<8;i++){
    const sid='CA'+random();
    const ws=await connect(sid,(await invite(sid,i%2===0)).xml);
    sockets.push(ws);
    ws.ping();
    await once(ws,'pong');
  }
  assert.equal((await invite('CA'+random())).status,429);
  const denied=await connect(spare,ticket.xml);
  assert.equal((await once(denied,'close'))[0],1008);
  const first=sockets.shift()!;
  first.close();
  await Promise.all([once(first,'close'),firstReleased]);
  assert.equal((await invite('CA'+random())).status,200);
});
test('all relay paths pin the voice, bias repair vocabulary and preserve short answers',async t=>{
  const {store,invite}=await harness(t);
  const r=store.repairs;
  t.mock.method(r,'verify',()=> 'Synthetic greeting');
  t.mock.method(r,'monitored',()=> undefined);
  const callback=repairWebhook(r,random(),'verify',{CallSid:'CA'+random()},'wss://voice.example.invalid/twilio/relay');
  for(const xml of [(await invite('CA'+random())).xml,(await invite('CA'+random(),true)).xml,callback]){
    assert.match(xml,/voice="Joanna-Neural"/);
    assert.match(xml,/ttsProvider="Amazon"/);
    assert.match(xml,/ignoreBackchannel="false"/);
    assert.match(xml,/hints="[^"]*FixLoop[^"]*plumber[^"]*"/);
    assert.doesNotMatch(xml,/hints="[^"]*(?:\d|yes|approve|decline)/i);
  }
});
test('relay emits one bounded timing record per final turn with no caller content',async t=>{
  const log=t.mock.method(console,'info',()=>{});
  const {invite,connect}=await harness(t);
  for(const practice of [false,true]){
    const sid='CA'+random();
    const ws=await connect(sid,(await invite(sid,practice)).xml);
    for(const last of [false,true]) ws.send(JSON.stringify({type:'prompt',last,voicePrompt:'Private example 5550100'}));
    await once(ws,'message');
    ws.close();
    await once(ws,'close');
  }
  assert.equal(log.mock.callCount(),2);
  for(const [i,call] of log.mock.calls.entries()){
    const entry=JSON.parse(String(call.arguments[0]));
    assert.deepEqual(Object.keys(entry).sort(),['durationMs','event','outcome','route']);
    assert.equal(entry.event,'voice_turn');
    assert.equal(entry.route,i===0?'quote':'practice');
    assert.equal(entry.outcome,'reply');
    assert.ok(Number.isFinite(entry.durationMs)&&entry.durationMs>=0);
  }
});
