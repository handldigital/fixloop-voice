import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import twilio from 'twilio';
import { WebSocket } from 'ws';
import { Store } from '../src/store.js';
import { Service, type Classifier } from '../src/service.js';
import { voice } from '../src/voice.js';

const options = {timeout:5000};
function classifierGate() {
  let resolve!: (value:boolean) => void;
  const promise = new Promise<boolean>(done => {resolve = done;});
  return {promise, resolve};
}

async function harness(t: TestContext, overrides: Partial<Parameters<typeof voice>[1]> = {}, classify?:Classifier) {
  const store = new Store(':memory:', 'owner');
  const service = new Service(store,classify);
  const origin = 'https://voice.example.invalid';
  const account = 'AC' + randomBytes(16).toString('hex');
  const token = randomBytes(24).toString('hex');
  const callSid = 'CA' + randomBytes(16).toString('hex');
  const server = voice(service,{origin,account,token,...overrides});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const base = 'http://127.0.0.1:' + address.port;
  t.after(async () => {
    server.drain();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  });

  const form = {AccountSid:account,CallSid:callSid};
  const response = await fetch(base+'/twilio/voice',{
    method:'POST',body:new URLSearchParams(form),
    headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin+'/twilio/voice',form)}
  });
  const xml = await response.text();
  assert.equal(response.status,200);
  const ticket = xml.match(/name="ticket" value="([^"]+)"/)?.[1];
  assert.ok(ticket);

  async function open() {
    const socket = new WebSocket(base.replace('http:','ws:')+'/twilio/relay',{
      headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(token,'wss://voice.example.invalid/twilio/relay',{})}
    });
    await once(socket,'open');
    const send = (data:object) => socket.send(JSON.stringify(data));
    const setup = (extra:object = {}) => send({type:'setup',accountSid:account,callSid,customParameters:{ticket},...extra});
    const prompt = (voicePrompt:string) => send({type:'prompt',voicePrompt,last:true});
    const receive = async () => JSON.parse((await once(socket,'message'))[0].toString());
    async function say(text:string) {
      prompt(text);
      return (await receive()).token as string;
    }
    async function sync() {
      socket.ping();
      await once(socket,'pong');
    }
    async function hangup() {
      // The client can finish its closing handshake before the server handles its close event.
      const ended = new Promise<void>(resolve => {
        const end = store.endCall.bind(store);
        store.endCall = id => {
          end(id);
          store.endCall = end;
          resolve();
        };
      });
      socket.close();
      await Promise.all([ended, once(socket,'close')]);
    }
    return {socket,setup,send,prompt,receive,say,sync,hangup};
  }
  const current = () => store.owned('owner',store.latest()!);
  return {store,current,server,base,xml,open,service};
}

test('voice routing is separate from owner routes and discards unfinished speech on hangup',options,async t => {
  const {base,xml} = await harness(t,{owner:async (_req,res) => {res.writeHead(401).end();}});
  for (const path of ['/owner','/owner/styles.css','/api/owner','/api/owner/calls?start=2']) {
    assert.equal((await fetch(base+path)).status,401);
  }
  for (const path of ['/owners','/api/ownerX','/api/session','/.env']) {
    assert.equal((await fetch(base+path)).status,404);
  }
  assert.match(xml,/reportInputDuringAgentSpeech="speech"/);
  assert.match(xml,/applicationReconnect="true"/);
  assert.match(xml,/partialPromptOnHangup="false"/);
  assert.match(xml,/echoPromptFiltering="true"/);
});

test('a bad ticket or duplicate cannot take over a call, reconnect needs a fresh readback',options,async t => {
  const {open,current,store} = await harness(t);
  const bad = await open();
  bad.setup({customParameters:{ticket:'invalid'}});
  assert.equal((await once(bad.socket,'close'))[0],1008);
  assert.equal(store.latest(),undefined);
  const first = await open();
  first.setup();
  assert.match(await first.say('$180'),/180/);
  const id = current().state.id;
  const duplicate = await open();
  duplicate.setup();
  assert.equal((await once(duplicate.socket,'close'))[0],1008);
  assert.equal(current().endedAt,null);
  assert.match(await first.say('Actually make that $280'),/280/);
  await first.hangup();

  const second = await open();
  second.setup({connectionType:'reconnect',reconnectAttempt:1});
  assert.match(await second.say('Yes'),/280/);
  assert.equal(current().state.id,id);
  assert.equal(current().state.status,'confirming');
  assert.equal(current().endedAt,null);
  await second.say('Yes');
  assert.equal(current().state.status,'pending');
  await second.hangup();
  assert.ok(current().endedAt);
  assert.equal(current().state.status,'pending');
});

test('an early yes while the price is being checked never confirms the unread total',options,async t => {
  const gate = classifierGate();
  const {open,current} = await harness(t,{},() => gate.promise);
  const c = await open();
  c.setup();
  c.prompt('$180');
  c.prompt('Yes');
  await c.sync();
  const reply = c.receive();
  gate.resolve(true);
  assert.match((await reply).token,/180/);
  await c.sync();
  assert.equal(current().state.status,'confirming');
  assert.match(await c.say('yes'),/review/);
  assert.equal(current().state.status,'pending');
});

test('a correction interrupted during classification cannot speak an outdated response',options,async t => {
  const gate = classifierGate();
  const {open,current} = await harness(t,{},text => text === '$180' ? gate.promise : Promise.resolve(true));
  const c = await open();
  c.setup();
  c.prompt('$180');
  await c.sync();
  c.send({type:'interrupt'});
  c.prompt('Make that $280');
  await c.sync();
  const reply = c.receive();
  gate.resolve(true);
  assert.match((await reply).token,/280/);
  assert.equal(current().state.amountCents,28000);
  assert.equal(current().state.events.some(e => e.amountCents === 18000),false);
});

test('a dropped correction retires the pending review even if classification finishes late',options,async t => {
  const gate = classifierGate();
  const {open,current,service} = await harness(t,{},text => text === '$280' ? gate.promise : Promise.resolve(true));
  const c = await open();
  c.setup();
  await c.say('$180');
  await c.say('Yes');
  const {id,version} = current().state;
  c.prompt('$280');
  await c.sync();
  await c.hangup();
  gate.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(current().endedAt);
  assert.notEqual(current().state.status,'pending');
  assert.throws(() => service.decision(id,'review',version,'approve'));
});

test('a silent call gets one reminder and then ends without a decision',options,async t => {
  const {open,current} = await harness(t,{silenceMs:50});
  const c = await open();
  c.setup();
  assert.match((await c.receive()).token,/still there/);
  assert.deepEqual(await c.receive(),{type:'end'});
  assert.equal(current().state.status,'collecting');
});

test('setup is time limited and a graceful drain closes active calls before storage shutdown',options,async t => {
  const {open,current,server,base} = await harness(t,{setupMs:60});
  const unattended = await open();
  assert.equal((await once(unattended.socket,'close'))[0],1008);
  const c = await open();
  c.setup();
  await c.say('$180');
  const disconnected = once(c.socket,'close');
  server.drain();
  assert.ok(current().endedAt);
  assert.equal((await disconnected)[0],1001);
  assert.equal((await fetch(base+'/ready')).status,503);
  assert.equal((await fetch(base+'/health')).status,200);
});

test('interrupted relay readbacks stay short, ignore partial playback as proof and stop safely',options,async t=>{
  const {open,current}=await harness(t);
  const c=await open();
  c.setup();
  await c.say('$280');
  for(let i=0;i<4;i++){
    c.send({type:'interrupt',utteranceUntilInterrupt:i?'I heard $280':'I heard'});
    c.prompt('Yes');
    const reply=await c.receive();
    if(i===0) assert.equal(reply.token,'$280, yes?');
    if(i===3) assert.equal(reply.type,'end');
    assert.equal(current().state.status,'confirming');
  }
  await c.hangup();
});

test('losing a correction during classification cannot re-arm the previous price',options,async t=>{
  const gate=classifierGate();
  const {open,current,service}=await harness(t,{},text=>text==='$280'?gate.promise:Promise.resolve(true));
  const c=await open();
  c.setup();
  await c.say('$180');
  await c.say('Yes');
  const {id,version}=current().state;
  c.prompt('$280');
  await c.sync();
  c.send({type:'interrupt'});
  await c.sync();
  gate.resolve(true);
  await c.say('Yes');
  await c.say('Yes');
  assert.throws(()=>service.decision(id,'retired',version,'approve'));
  assert.equal(current().state.status,'collecting');
  assert.equal(current().state.amountCents,null);
  assert.throws(()=>service.decision(id,'new',current().state.version,'approve'));
  await c.say('Actually make it $280');
  await c.say('Yes');
  assert.equal(current().state.status,'pending');
  assert.equal(current().state.amountCents,28000);
});

for(const fragment of [
  {last:false,voicePrompt:'Actually change that to $480'},
  {last:true,turnState:'start',voicePrompt:'Withdraw my quote'}
]) test('a lost partial withdraws owner access before and after disconnect: '+fragment.voicePrompt,options,async t=>{
  const {open,current,service}=await harness(t);
  const c=await open();c.setup();
  await c.say('$280');await c.say('yes');
  const {id,version,status}=current().state;
  assert.equal(status,'pending');
  c.send({type:'prompt',...fragment});
  await c.sync();
  const approve=(key:string)=>service.decision(id,key,version,'approve',{name:'owner',amountCents:28000});
  assert.throws(()=>approve('during'));
  await c.hangup();
  assert.throws(()=>approve('after'));
  assert.ok(current().state.version>version);
  assert.equal(current().state.amountCents,null);
});

test('partial replacement during readback survives a lost final and buffered assent',options,async t=>{
  const {open,current}=await harness(t);
  const c=await open();c.setup();
  await c.say('$280');
  c.send({type:'prompt',last:false,voicePrompt:'No, make it $480'});
  c.send({type:'prompt',last:false,voicePrompt:'Yes'});
  await c.say('Yes');
  assert.equal(current().state.status,'collecting');
  assert.equal(current().state.amountCents,null);
  assert.match(await c.say('$480'),/480/);
  c.send({type:'prompt',last:false,voicePrompt:'Ye'});
  c.send({type:'prompt',last:false,voicePrompt:'Yes'});
  await c.sync();
  assert.equal(current().state.status,'confirming');
  await c.say('Yes');
  assert.equal(current().state.status,'pending');
  assert.equal(current().state.amountCents,48000);
});

test('a fragment during a delayed price check retires both prices',options,async t=>{
  const gate=classifierGate();
  const {open,current}=await harness(t,{},text=>text==='$480'?gate.promise:Promise.resolve(true));
  const c=await open();c.setup();
  await c.say('$280');await c.say('yes');
  c.prompt('$480');await c.sync();
  c.send({type:'prompt',last:false,voicePrompt:'Hold on, scrap that'});
  await c.sync();gate.resolve(true);
  await c.say('Yes');
  assert.equal(current().state.status,'collecting');
  assert.equal(current().state.amountCents,null);
});

test('lost partial prompts for a fresh price without waiting for the full silence timeout',{timeout:4500},async t=>{
  const {open,current}=await harness(t);
  const c=await open();c.setup();await c.say('$180');await c.say('yes');
  const heard=c.receive();
  c.send({type:'prompt',last:false,voicePrompt:'Scrap that'});
  assert.match((await heard).token,/repeat.*total/i);
  assert.equal(current().state.amountCents,null);
  await c.say('yes');
  assert.equal(current().state.status,'collecting');
});

test('activity tracks only active signed calls and does not count probe traffic',options,async t=>{
  const {open,server,base}=await harness(t);
  const before=server.activity();
  assert.equal(before.activeCalls,0);
  await fetch(base+'/health');
  assert.deepEqual(server.activity(),before);
  const c=await open();c.setup();await c.sync();
  assert.equal(server.activity().activeCalls,1);
  await c.say('$280');await c.hangup();
  const after=server.activity();
  assert.equal(after.activeCalls,0);
  assert.ok(after.lastActivity>=before.lastActivity);
  assert.deepEqual(Object.keys(after).sort(),['activeCalls','lastActivity','ownerSessions']);
});
