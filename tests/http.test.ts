import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import twilio from 'twilio';
import { WebSocket } from 'ws';
import { Store } from '../src/store.js';
import { browser } from '../src/http.js';
import { Service } from '../src/service.js';
import { voice } from '../src/voice.js';

async function start(server: Server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  return 'http://127.0.0.1:' + address.port;
}

test('only the matching local owner token can decide, with no live session crossover', async t => {
  const db = new Store();
  const server = browser(new Service(db));
  const url = await start(server);
  t.after(() => { server.close(); db.close(); });
  const response = await fetch(url + '/api/session');
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const {ownerToken} = await response.json() as {ownerToken:string};
  const post = (action: string, data: object, token = '') => fetch(url + '/api/' + action,{
    method:'POST',headers:{cookie, 'content-type':'application/json',authorization:'Bearer ' + token},
    body:JSON.stringify(data)
  });
  assert.equal((await post('turn',{requestId:'x',text:'The quote is $180.'})).status,200);
  assert.equal((await post('turn',{requestId:'y',text:'Actually, make that $280.'})).status,200);
  assert.equal((await post('turn',{requestId:'z',text:'Yes, I confirm $280.'})).status,200);
  const decision = { requestId:'a',version:2,decision:'approve' };
  assert.equal((await post('decision',decision)).status,403);
  assert.equal((await post('decision?live=1',decision,ownerToken)).status,401);
  assert.equal((await post('decision',{...decision,version:1},ownerToken)).status,409);
  assert.equal((await post('decision',decision,ownerToken)).status,200);
  assert.equal((await fetch(url + '/api/session',{headers:{origin:'https://invalid.example'}})).status,403);
});

test('signed TwiML and Relay handshake, partial prompts, interruption, and correction', {timeout:5000}, async t => {
  const db = new Store();
  const origin = 'https://test.example';
  const token = randomBytes(20).toString('hex');
  const account = 'AC' + 'a'.repeat(32);
  const callSid = 'CA' + 'b'.repeat(32);
  const server = voice(new Service(db),{ origin,token,account });
  const url = await start(server);
  t.after(() => {server.drain();server.close();db.close();});
  const form = {AccountSid:account,CallSid:callSid};
  const webhook = (sig:string) => fetch(url + '/twilio/voice',{
    method:'POST',body:new URLSearchParams(form),headers:{'x-twilio-signature':sig}
  });
  assert.equal((await fetch(url + '/api/session')).status,404);
  assert.equal((await webhook('bad')).status,403);
  const signature = twilio.getExpectedTwilioSignature(token,origin + '/twilio/voice',form);
  const xml = await (await webhook(signature)).text();
  assert.match(xml,/ConversationRelay/);
  assert.equal(await (await webhook(signature)).text(),xml);
  const ticket = xml.match(/name="ticket" value="([^"]+)"/)?.[1];
  assert.ok(ticket);
  const wsUrl = url.replace('http:', 'ws:') + '/twilio/relay';
  const bad = new WebSocket(wsUrl);
  const [err] = await once(bad,'error');
  assert.match(err.message,/403/);
  const signed = twilio.getExpectedTwilioSignature(token,'wss://test.example/twilio/relay',{});
  const socket = new WebSocket(wsUrl,{headers:{'x-twilio-signature':signed}});
  t.after(() => socket.terminate());
  await once(socket,'open');
  const send = (data:object) => socket.send(JSON.stringify(data));
  send({type:'setup',callSid,accountSid:account,customParameters:{ticket}});
  send({type:'prompt',last:false,voicePrompt:'$100'});
  for (const voicePrompt of ['$180','Make that $280','yes']) {
    if (voicePrompt === 'Make that $280') send({type:'interrupt'});
    send({type:'prompt',last:true,voicePrompt});
    const [reply] = await once(socket,'message');
    assert.equal(JSON.parse(reply.toString()).type,'text');
  }
  const {state} = db.read(db.latest()!,true);
  assert.equal(state.version,2);
  assert.equal(state.amountCents,28000);
  assert.equal(state.status,'pending');
  assert.equal(state.events.filter(e => e.type === 'interrupt').length,1);
});
