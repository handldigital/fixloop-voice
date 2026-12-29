import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import twilio from 'twilio';
import {WebSocket} from 'ws';
import {Monitor} from '../src/monitor.js';
import {Store} from '../src/store.js';
import {Service} from '../src/service.js';
import {voice} from '../src/voice.js';
import {ownerRoutes,passwordHash} from '../src/owner.js';
import {challenge} from '../src/callback.js';

test('signed opt-in media, session-bound audio and one-shot human transfer on loopback', {timeout:12000}, async t=>{
  const rand=()=>randomBytes(16).toString('hex');
  const account='AC'+rand(),token=rand(),sid='CA'+rand(),streamSid='MZ'+rand();
  const origin='https://monitor.example.invalid', host=new URL(origin).host;
  const db=new Store(':memory:','owner');
  const service=new Service(db);
  const password=rand();
  const r=db.repairs;
  r.monitor=new Monitor(account,'SK'+rand(),rand(),'owner','AP'+rand());
  const owner=ownerRoutes(service,{username:'owner',hash:await passwordHash(password)},origin);
  const server=voice(service,{origin,token,account,owner,monitorSession:owner.monitorSession});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const local='http://127.0.0.1:'+address.port;
  const sockets:WebSocket[]=[];
  t.after(async()=>{
    for(const socket of sockets) socket.terminate();
    server.drain();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    db.close();
  });
  let csrf='',cookie='';
  // Only loopback HTTP and WebSocket. Built-in fetch overrides Host, so use node:http below.
  const {request}=await import('node:http');
  function http(path:string,body?:string,extra:Record<string,string>={}){
    return new Promise<{status:number,text:string,cookie?:string}>((resolve,reject)=>{
      const req=request(local+path,{method:body?'POST':'GET',agent:false,
        headers:{origin,host,cookie,'content-type':'application/json','x-csrf-token':csrf,...extra}},res=>{
        let text='';
        res.setEncoding('utf8');
        res.on('data',chunk=>text+=chunk);
        res.on('end',()=>resolve({status:res.statusCode!,text,cookie:res.headers['set-cookie']?.[0]?.split(';')[0]}));
      });
      req.on('error',reject);
      req.end(body);
    });
  }
  async function command(data?:object){
    const result=await http('/api/owner/monitor',data?JSON.stringify(data):undefined);
    assert.equal(result.status,200,result.text);
    return JSON.parse(result.text);
  }
  async function ws(path:string,authenticated=false) {
    const socket=new WebSocket(local.replace('http:','ws:')+path,{headers:authenticated?{host,origin,cookie}:
      {'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin.replace('https:','wss:')+path,{})}});
    sockets.push(socket);
    await once(socket,'open');
    return socket;
  }
  assert.equal((await http('/api/owner/monitor')).status,401);
  const login=await http('/api/owner/login',JSON.stringify({username:'owner',password}));
  cookie=login.cookie!;
  assert.equal((await http('/api/owner/monitor','{}')).status,403);
  csrf=JSON.parse(login.text).csrf;
  for(const path of ['/owner/monitor.html','/owner/monitor.js','/owner/voice-sdk.js'])
    assert.equal((await http(path)).status,200,path);
  assert.equal((await http('/owner/supervision.html')).status,404);
  let ticket='';
  r.enable('+91'+'7'.repeat(10),async(_,key,monitored)=>{
    assert.equal(monitored,true);
    ticket=key;
    return sid;
  });
  const c=(await r.action('owner',{action:'start'})).cases[0]!;
  const session=await r.action('owner',{action:'callback',id:c.id,revision:c.revision,consent:true});
  assert.ok('pin' in session&&session.pin);
  const path='/twilio/repairs/'+ticket;
  assert.match(challenge(origin+path,true),/consent to live monitoring/);
  async function post(step:string,form:Record<string,string>={},signed=true){
    const fields={AccountSid:account,CallSid:sid,...form};
    const url=path+'/'+step;
    return http(url,new URLSearchParams(fields).toString(),{'content-type':'application/x-www-form-urlencoded',
      'x-twilio-signature':signed?twilio.getExpectedTwilioSignature(token,origin+url,fields):'bad'});
  }
  assert.deepEqual((await command()).calls,[]);
  const xml=(await post('verify',{Digits:session.pin})).text;
  assert.match(xml,/both_tracks/);
  assert.match(xml,/\/twilio\/audio/);
  assert.match(xml,/\/handoff/);
  const id=(await command()).calls[0].id;
  assert.ok(xml.includes(id));
  const relay=await ws('/twilio/relay');
  const send=(socket:WebSocket,data:object)=>socket.send(JSON.stringify(data));
  const read=async(socket:WebSocket)=>JSON.parse((await once(socket,'message'))[0].toString());
  send(relay,{type:'setup',callSid:sid,accountSid:account,customParameters:{repair:ticket}});
  send(relay,{type:'prompt',voicePrompt:'My kitchen sink is leaking',last:true});
  assert.match((await read(relay)).token,/drip/);
  const audio=await ws('/twilio/audio');
  send(audio,{event:'start',streamSid,start:{streamSid,accountSid:account,callSid:sid,tracks:['inbound','outbound'],
    customParameters:{monitor:id},mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}}});
  const {ticket:listenTicket}=await command({action:'listen',id});
  const client=await ws('/owner/listen?ticket='+listenTicket,true);
  const {identity}=await command({action:'register'});
  const take={action:'takeover',id,identity};
  assert.equal((await http('/api/owner/monitor',JSON.stringify(take))).status,409);
  for(const track of ['inbound','outbound']){
    const media={track,payload:Buffer.alloc(160,255).toString('base64')};
    send(audio,{event:'media',streamSid,media});
    assert.deepEqual(await read(client),media);
  }
  const ended=read(relay);
  assert.equal((await command(take)).ok,true);
  assert.equal((await ended).type,'end');
  assert.equal((await post('handoff',{},false)).status,403);
  const transfer=await post('handoff',{HandoffData:'{"reasonCode":"supervisor"}'});
  assert.equal(transfer.status,200);
  assert.ok(transfer.text.includes(identity)&&transfer.text.includes(id));
  assert.match(transfer.text,/<Client>/);
  assert.doesNotMatch(transfer.text,/<Number>/);
  assert.doesNotMatch((await post('handoff')).text,/<Dial/);
  relay.close();
  await once(relay,'close');
  const last=r.list('owner').cases[0]!;
  assert.equal(last.state.status,'escalated');
  assert.equal(last.calling,false);
  assert.equal(last.state.permission,false);
  assert.equal(last.state.quote.amountCents,null);
});
