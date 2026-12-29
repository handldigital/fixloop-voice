import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocket,WebSocketServer} from 'ws';
import {AudioRelay} from '../src/audio.js';

const id='monitor-1',account='AC'+'a'.repeat(32),call='CA'+'b'.repeat(32),streamSid='MZ'+'c'.repeat(32);
const start={
  event:'start',sequenceNumber:'1',streamSid,
  start:{accountSid:account,callSid:call,streamSid,tracks:['inbound','outbound'],
    customParameters:{monitor:id},mediaFormat:{encoding:'audio/x-mulaw',channels:1,sampleRate:8000}}
};
const payload=Buffer.alloc(160,0xff).toString('base64');
const media=(track='inbound',seq=2)=>({
  event:'media',sequenceNumber:String(seq),streamSid,
  media:{track,payload,chunk:'1',timestamp:'0'}
});
async function setup(t:TestContext,idleMs=15000){
  const relay=new AudioRelay(idleMs);
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  const address=server.address();
  assert(address&&typeof address!=='string');
  t.after(()=>{
    relay.close(id);
    for(const ws of server.clients)ws.terminate();
    server.close();
  });
  const pair=async(accept:(ws:WebSocket)=>void)=>{
    const accepted=once(server,'connection');
    const client=new WebSocket('ws://127.0.0.1:'+address.port);
    const opened=once(client,'open');
    const [ws]=await accepted as [WebSocket];
    await opened;
    accept(ws);
    return {ws,client,send:(data:unknown)=>client.send(JSON.stringify(data))};
  };
  const source=()=>pair(ws=>relay.attach(ws));
  const listener=(key=id)=>pair(ws=>relay.subscribe(key,ws));
  relay.register(id,call,account);
  return {relay,source,listener};
}

test('Twilio live stream forwards only the selected tracks to authenticated subscribers',async t=>{
  const {relay,source,listener}=await setup(t);
  const sender=await source();
  const first=await listener();
  assert(!relay.listening(id));
  sender.send({event:'connected',protocol:'Call',version:'1.0.0'});
  sender.send(start);
  sender.send(media());
  const [frame]=await once(first.client,'message');
  assert.deepEqual(JSON.parse(frame.toString()),{track:'inbound',payload});
  assert(relay.listening(id));
  assert(!relay.listening('unknown'));
  const second=await listener();
  sender.send(media('outbound',3));
  for(const [buffer] of await Promise.all([once(first.client,'message'),once(second.client,'message')]))
    assert.deepEqual(JSON.parse(buffer.toString()),{track:'outbound',payload});
  const ended=Promise.all([once(first.client,'close'),once(second.client,'close'),once(sender.client,'close')]);
  sender.send({event:'stop',sequenceNumber:'4',streamSid,stop:{callSid:call,accountSid:account}});
  assert.deepEqual((await ended).map(([code])=>code),[1000,1000,1000]);
  assert(!relay.listening(id));
});

test('Unknown subscriptions and wrong source credentials cannot consume or replace a stream',async t=>{
  const {relay,source,listener}=await setup(t);
  const unknown=await listener('other');
  assert.equal((await once(unknown.client,'close'))[0],1008);
  const sink=await listener();
  for(const bad of [{callSid:'other'},{accountSid:'other'},{customParameters:{monitor:'other'}},
    {mediaFormat:{sampleRate:44100}},{streamSid:'other'},{tracks:['invalid']}]){
    const rejected=await source();
    rejected.send({...start,start:{...start.start,...bad}});
    assert.equal((await once(rejected.client,'close'))[0],1008);
  }
  const sender=await source();
  sender.send(start);
  sender.send(media());
  await once(sink.client,'message');
  relay.register(id,'different-call','different-account');
  const duplicate=await source();
  duplicate.send(start);
  assert.equal((await once(duplicate.client,'close'))[0],1008);
  assert(relay.listening(id));
  const closed=once(sink.client,'close');
  sender.client.close();
  await closed;
  assert(!relay.listening(id));
});

test('Subscriber frame injection, slow clients and excess listeners are isolated from the caller',async t=>{
  const {relay,source,listener}=await setup(t);
  const sender=await source();
  const normal=await listener(),slow=await listener(),rogue=await listener();
  const extra=await listener();
  assert.equal((await once(extra.client,'close'))[0],1008);
  rogue.send(media());
  assert.equal((await once(rogue.client,'close'))[0],1008);
  Object.defineProperty(slow.ws,'bufferedAmount',{value:1024*1024});
  sender.send(start);
  sender.send(media());
  const [closed]=await Promise.all([once(slow.client,'close'),once(normal.client,'message')]);
  assert.equal(closed[0],1013);
  assert(relay.listening(id));
  normal.client.close();
  await once(normal.ws,'close');
  assert(!relay.listening(id));
  assert.equal(sender.client.readyState,WebSocket.OPEN);
  relay.close(id);
  assert.equal((await once(sender.client,'close'))[0],1000);
});

test('Malformed payloads and replayed frames terminate the monitor',async t=>{
  const {relay,source,listener}=await setup(t);
  for(const bad of [
    {...media(),streamSid:'wrong'},media('invalid'),media('outbound',1),
    {...media(),media:{track:'inbound',payload:'not-base64'}},
    {...media(),media:{track:'inbound',payload:'A'.repeat(4100)}},start,null
  ]){
    relay.register(id,call,account);
    const sender=await source();
    const sink=await listener();
    const finished=Promise.all([once(sender.client,'close'),once(sink.client,'close')]);
    sender.send(start);
    sender.send(bad);
    assert.equal((await finished)[0][0],1008);
    assert(!relay.listening(id));
  }
  const binary=await source();
  binary.client.send(Buffer.from('bad'));
  assert.equal((await once(binary.client,'close'))[0],1008);
});

test('Unbound and idle sockets expire even without media',async t=>{
  const {relay,source,listener}=await setup(t,200);
  const pending=await source();
  const sender=await source();
  const sink=await listener();
  const finished=Promise.all([once(pending.client,'close'),once(sender.client,'close'),once(sink.client,'close')]);
  sender.send(start);
  assert.deepEqual((await finished).map(([code])=>code),[1008,1000,1000]);
  assert(!relay.listening(id));
});

test('No pre-subscription audio is replayed and a stale stream cannot authorize handoff',async t=>{
  const {relay,source,listener}=await setup(t);
  const sender=await source();
  sender.send(start);
  sender.send(media());
  sender.client.ping();
  await once(sender.client,'pong');
  assert(!relay.listening(id));
  const sink=await listener();
  assert(!relay.listening(id));
  sender.send(media('outbound',3));
  const [frame]=await once(sink.client,'message');
  assert.equal(JSON.parse(frame.toString()).track,'outbound');
  assert(relay.listening(id));
  const later=Date.now()+3000;
  t.mock.method(Date,'now',()=>later);
  assert(!relay.listening(id));
});
