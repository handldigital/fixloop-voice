// Local-only simulator. Never loads environment files or contact directories.
// Both the webhook and relay are sent to the ephemeral loopback listener.
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import twilio from 'twilio';
import {WebSocket} from 'ws';
import {Store} from '../src/store.js';
import {Service} from '../src/service.js';
import {voice} from '../src/voice.js';
import {judgeGreeting} from '../src/judge.js';

const synthetic=()=>randomBytes(16).toString('hex');
const account='AC'+synthetic(), token=synthetic(), sid='CA'+synthetic();
const origin='https://judge.example.invalid';
const store=new Store();
const server=voice(new Service(store),{origin,account,token,judge:true,trustedProxies:['127.0.0.1'],localJudgePreview:true,silenceMs:120000});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const addr=server.address();
if(!addr||typeof addr==='string') throw new Error('Expected local socket');
const base='http://127.0.0.1:'+addr.port;
const route='/twilio/judge',relay='/twilio/relay';
const form={AccountSid:account,CallSid:sid};
try {
  const response=await fetch(base+route,{method:'POST',body:new URLSearchParams(form),redirect:'error',
    headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin+route,form)}});
  const key=(await response.text()).match(/name="judge" value="([^"]+)"/)?.[1];
  if(!response.ok||!key) throw new Error('Synthetic session unavailable');
  const ws=new WebSocket(base.replace('http:','ws:')+relay,{headers:{
    'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin.replace('https:','wss:')+relay,{})}});
  await once(ws,'open');
  const input=createInterface({input:process.stdin});
  const send=(data:object)=>{if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify(data));};
  send({type:'setup',accountSid:account,callSid:sid,customParameters:{judge:key}});
  console.log('Open '+base+'/judge');
  console.log('Type fictional plumber replies here. Use /interrupt to cut off a readback or /exit to stop.');
  console.log('Assistant> '+judgeGreeting);
  ws.on('message',data=>{
    const m=JSON.parse(data.toString());
    if(m.type==='text') console.log('Assistant> '+m.token);
    if(m.type==='end') ws.close();
  });
  input.on('line',line=>{
    if(line==='/exit') return input.close();
    if(line==='/interrupt') return send({type:'interrupt'});
    if(line.trim()) send({type:'prompt',voicePrompt:line,last:true});
  });
  input.once('close',()=>ws.close());
  try { await once(ws,'close'); } finally { input.close(); }
} finally {
  server.drain();
  server.close();
  server.closeAllConnections();
  store.close();
}
