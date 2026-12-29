import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {WebSocket} from 'ws';
import twilio from 'twilio';
import {Store} from '../src/store.js';
import {Service} from '../src/service.js';
import {voice} from '../src/voice.js';

test('one signed inbound rehearsal goes from a leak to verification without touching the owner inbox or dialing', {timeout:10000},async t=>{
  const store=new Store(':memory:','owner');
  let checks=0;
  const svc=new Service(store,async()=>{checks++;return true;});
  const random=()=>randomBytes(16).toString('hex');
  const account='AC'+random(),token=random(),sid='CA'+random();
  const origin='https://practice.example.invalid';
  const server=voice(svc,{account,token,origin,practice:true});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  assert.ok(addr&&typeof addr!=='string');
  const url='http://127.0.0.1:'+addr.port;
  t.after(async()=>{
    server.drain();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    store.close();
  });
  const form={AccountSid:account,CallSid:sid};
  const path='/twilio/practice';
  function post(signed:boolean) {
    return fetch(url+path,{method:'POST',body:new URLSearchParams(form),
      headers:{'x-twilio-signature':signed?twilio.getExpectedTwilioSignature(token,origin+path,form):'invalid'}});
  }
  assert.equal((await post(false)).status,403);
  const xml=await (await post(true)).text();
  const practice=xml.match(/name="practice" value="([^"]+)"/)?.[1];
  assert.ok(practice,xml);
  assert.doesNotMatch(xml,/Stream|Dial|Record/);
  async function connect() {
    const socket=new WebSocket(url.replace('http:','ws:')+'/twilio/relay',{headers:{
      'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin.replace('https:','wss:')+'/twilio/relay',{})}});
    await once(socket,'open');
    socket.send(JSON.stringify({type:'setup',accountSid:account,callSid:sid,customParameters:{practice}}));
    return socket;
  }
  const ws=await connect();
  const say=async(voicePrompt:string,expected:RegExp)=>{
    ws.send(JSON.stringify({type:'prompt',last:true,voicePrompt}));
    assert.match(JSON.parse((await once(ws,'message'))[0].toString()).token,expected);
  };
  await say('My kitchen sink is leaking.',/drip/);
  const replay=await connect();
  assert.equal((await once(replay,'close'))[0],1008);
  await say('A small contained drip.',/plumber/);
  await say('Yes, request a quote.',/play the plumber/);
  await say('The total is $180.',/180/);
  ws.send(JSON.stringify({type:'interrupt'}));
  await say('Actually make that $280.',/280/);
  await say('Yes I confirm $280.',/play the owner.*280/);
  await say('Approve',/approve.*280/);
  await say('Yes record it',/approve.*280.*yes or no/);
  ws.send(JSON.stringify({type:'prompt',last:false,voicePrompt:'No, I changed my mind, decline'}));
  await say('Yes',/approve or decline.*280/i);
  await say('Approve',/approve.*280/);
  ws.send(JSON.stringify({type:'prompt',last:false,voicePrompt:'Yes'}));
  await say('Yes, confirm.',/play the plumber.*morning/);
  await say('Tomorrow morning',/play the tenant/);
  await say('Yes, book it',/play the plumber.*completed/);
  await say('Repair completed',/play the tenant.*still leaking/);
  await say('The leak is fixed',/closed/);
  assert.equal(checks,2);
  assert.equal(store.repairs.list('owner').cases.length,0);
  assert.equal(store.queue('owner',null).calls.length,0);
  ws.close();
  await once(ws,'close');
});
