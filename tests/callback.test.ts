import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {WebSocket} from 'ws';
import twilio from 'twilio';
import {Service} from '../src/service.js';
import {Store} from '../src/store.js';
import {voice} from '../src/voice.js';
import {configureCallbacks,challenge,handleRepair} from '../src/callback.js';

test('call setup is opt in, with a neutral DTMF prompt before any disclosure',t=>{
  const store=new Store();
  t.after(()=>store.close());
  const r=store.repairs;
  configureCallbacks(r,{},'https://example.invalid','','');
  assert.equal(r.list('owner').enabled,false);
  assert.throws(()=>configureCallbacks(r,{FIXLOOP_CALLBACKS:'true',TWILIO_VOICE_FROM:'+91'+'7'.repeat(10)},'https://example.invalid','',''));
  const xml=challenge('https://example.invalid/path');
  assert.match(xml,/numDigits="6"/);
  assert.match(xml,/input="dtmf"/);
  assert.doesNotMatch(xml,/plumber|owner|sink|4B|price/i);
});

test('signed callbacks unlock one relay only, interrupted quote reaches the next role once', {timeout:10000},async t=>{
  const metrics=t.mock.method(console,'info',()=>{});
  const store=new Store(':memory:','owner');
  const r=store.repairs;
  const origin='https://voice.example.invalid';
  const token=randomBytes(24).toString('hex');
  const account='AC'+randomBytes(16).toString('hex');
  const callSid='CA'+randomBytes(16).toString('hex');
  const service=new Service(store,async()=>true);
  const server=voice(service,{origin,token,account});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  if(!address||typeof address==='string') throw new Error();
  const local='http://127.0.0.1:'+address.port;
  t.after(async()=>{
    server.drain();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    store.close();
  });
  let ticket='';
  r.enable('+91'+'7'.repeat(10),async(_,key)=>{ticket=key;return callSid;});
  let c=(await r.action('owner',{action:'start'})).cases[0]!;
  for(const text of ['My kitchen sink is leaking','Contained drip','Yes, request a quote']){
    c=(await r.action('owner',{action:'turn',id:c.id,revision:c.revision,text})).cases[0]!;
  }
  const session=await r.action('owner',{action:'callback',id:c.id,revision:c.revision,consent:true});
  assert.ok('pin' in session&&session.pin);
  async function post(action:string,params:Record<string,string>,signed=true){
    const path='/twilio/repairs/'+ticket+'/'+action;
    const form={CallSid:callSid,AccountSid:account,...params};
    return fetch(local+path,{method:'POST',body:new URLSearchParams(form),
      headers:{'x-twilio-signature':signed?twilio.getExpectedTwilioSignature(token,origin+path,form):'invalid'}});
  }
  assert.equal((await post('verify',{Digits:session.pin},false)).status,403);
  const xml=await (await post('verify',{Digits:session.pin})).text();
  assert.match(xml,/ConversationRelay/);
  assert.match(xml,/name="repair"/);
  assert.match(await (await post('verify',{Digits:session.pin})).text(),/Hangup/);
  const ws=new WebSocket(local.replace('http:','ws:')+'/twilio/relay',{
    headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin.replace('https:','wss:')+'/twilio/relay',{})}});
  await once(ws,'open');
  const send=(m:object)=>ws.send(JSON.stringify(m));
  send({type:'setup',accountSid:account,callSid,customParameters:{repair:ticket}});
  async function say(voicePrompt:string){
    send({type:'prompt',last:true,voicePrompt});
    return String(JSON.parse((await once(ws,'message'))[0].toString()).token);
  }
  assert.match(await say('The total is 180 dollars'),/180/);
  send({type:'interrupt'});
  assert.match(await say('Actually make that 280 dollars'),/280/);
  assert.match(await say('Yes I confirm 280 dollars'),/owner review/);
  ws.close();
  await once(ws,'close');
  assert.equal((await post('status',{CallStatus:'completed'})).status,200);
  const latest=r.list('owner').cases[0]!;
  assert.equal(latest.state.role,'owner');
  assert.equal(latest.state.quote.amountCents,28000);
  assert.equal(latest.state.attempts,0);
  assert.equal(metrics.mock.callCount(),3);
  for(const event of metrics.mock.calls){
    const record=JSON.parse(String(event.arguments[0]));
    assert.deepEqual(record,{event:'voice_turn',route:'callback',outcome:'reply',durationMs:record.durationMs});
    assert.ok(Number.isFinite(record.durationMs));
  }
});

for(const role of ['owner','plumber']) test('a lost '+role+' correction suspends confirmation on the private relay',async t=>{
  const store=new Store(':memory:','owner');
  const r=store.repairs;
  const sid='CA'+randomBytes(16).toString('hex');
  let ticket='';
  r.enable('+91'+'7'.repeat(10),async(_,key)=>{ticket=key;return sid;});
  let c=(await r.action('owner',{action:'start'})).cases[0]!;
  const path=['My kitchen sink is leaking','contained drip','yes','$280','yes'];
  for(const text of path.slice(0,role==='owner'?5:3))
    c=(await r.action('owner',{action:'turn',id:c.id,revision:c.revision,text})).cases[0]!;
  const session=await r.action('owner',{action:'callback',id:c.id,revision:c.revision,consent:true});
  assert.ok('pin' in session&&session.pin);
  r.verify(ticket,sid,session.pin);
  const replies:string[]=[];
  const socket=Object.assign(new EventEmitter(),{
    readyState:WebSocket.OPEN,send:(message:string)=>replies.push(JSON.parse(message).token),close:()=>assert.fail('unexpected disconnect')
  });
  t.mock.timers.enable({apis:['setTimeout']});
  const release=handleRepair(socket as unknown as WebSocket,r,ticket,sid,10000);
  t.after(()=>{release();store.close();});
  function send(voicePrompt:string,last=true){socket.emit('message',Buffer.from(JSON.stringify({type:'prompt',last,voicePrompt})),false);}
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
  send(role==='owner'?'Approve':'$280');await flush();
  assert.match(replies.at(-1)!,/280/);
  send(role==='owner'?'Wait, decline instead':'Change it to $480',false);
  t.mock.timers.tick(2400);
  assert.match(replies.at(-1)!,/repeat/i);
  send('yes');await flush();
  const state=r.list('owner').cases[0]!.state;
  assert.equal(state.role,role);
  assert.equal(state.decision,null);
  if(role==='plumber')assert.equal(state.quote.amountCents,null);
  else assert.equal(state.quote.status,'pending');
  send(role==='owner'?'Decline':'$480');await flush();
  assert.match(replies.at(-1)!,role==='owner'?/decline.*280/i:/480/);
  send('Yes',false);send('Yes');await flush();
  const updated=r.list('owner').cases[0]!.state;
  assert.equal(updated.quote.status,role==='owner'?'declined':'pending');
  assert.equal(updated.quote.amountCents,role==='owner'?28000:48000);
});
