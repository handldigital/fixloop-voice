import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {request} from 'node:http';
import {WebSocket} from 'ws';
import twilio from 'twilio';
import {voice} from '../src/voice.js';
import {Service,type Classifier} from '../src/service.js';
import type {Proposer} from '../src/proposals.js';
import {Store} from '../src/store.js';

const random=()=>randomBytes(16).toString('hex');
const origin='https://judge.example.invalid';
const account='AC'+random(),token=random();
const path='/twilio/judge';
const opts={timeout:7500};
async function setup(t:TestContext,judge=true,classify?:Classifier,propose?:Proposer){
  const store=new Store(':memory:','owner');
  const server=voice(new Service(store,classify,undefined,propose),{origin,token,account,judge,trustedProxies:['127.0.0.1']});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const a=server.address(); assert.ok(a&&typeof a!=='string');
  const base='http://127.0.0.1:'+a.port;
  t.after(async()=>{server.drain();await new Promise<void>(done=>server.close(()=>done()));store.close();});
  const web=(route:string,data?:object,bearer='',source=origin,peer='192.0.2.15')=>new Promise<{status:number;body:string}>((resolve,reject)=>{
    const req=request(base+route,{method:data?'POST':'GET',headers:{host:new URL(origin).host,origin:source,'x-forwarded-for':peer,
      'content-type':'application/json',authorization:'Bearer '+bearer}},res=>{
      let body='';res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve({status:res.statusCode!,body}));
    });
    req.on('error',reject); req.end(data?JSON.stringify(data):undefined);
  });
  async function invite(sid:string,signed=true){
    const form={AccountSid:account,CallSid:sid};
    return fetch(base+path,{method:'POST',body:new URLSearchParams(form),headers:{
      'x-twilio-signature':signed?twilio.getExpectedTwilioSignature(token,origin+path,form):'invalid'}});
  }
  async function call(){
    const sid='CA'+random(),response=await invite(sid);
    assert.equal(response.status,200);
    const xml=await response.text();
    assert.match(xml,/plumber/i);
    assert.doesNotMatch(xml,/play the (?:tenant|owner)|<Dial|<Stream|<Record/);
    const key=xml.match(/name="judge" value="([^"]+)"/)?.[1]; assert.ok(key);
    const ws=new WebSocket(base.replace('http:','ws:')+'/twilio/relay',{headers:{
      'x-twilio-signature':twilio.getExpectedTwilioSignature(token,origin.replace('https:','wss:')+'/twilio/relay',{})}});
    await once(ws,'open');
    const send=(m:object)=>ws.send(JSON.stringify(m));
    send({type:'setup',accountSid:account,callSid:sid,customParameters:{judge:key}});
    const hear=async()=>String(JSON.parse((await once(ws,'message'))[0].toString()).token);
    const say=async(voicePrompt:string)=>{send({type:'prompt',voicePrompt,last:true});return hear();};
    const confirm=async()=>{
      const reply=await say('Exactly');
      assert.match(reply,/code/i);
      const code=reply.match(/(?:\d[ ,.-]+){7}\d/)?.[0].replace(/\D/g,'');
      assert.ok(code);
      return code;
    };
    return {ws,send,say,hear,confirm};
  }
  async function pair(code:string){
    const result=await web('/api/judge/pair',{code});
    assert.equal(result.status,200);
    return JSON.parse(result.body) as {token:string;amountCents:number;previousCents:number;version:number};
  }
  const decide=(key:string,version:number,amountCents:number,decision='approve',confirmed=true)=>
    web('/api/judge/decision',{version,amountCents,decision,confirmed},key);
  return {call,web,invite,pair,decide,store};
}

test('judge page and inbound route are off by default and require signed traffic when enabled',opts,async t=>{
  const off=await setup(t,false);
  assert.equal((await off.invite('CA'+random())).status,404);
  assert.equal((await off.web('/judge')).status,404);
  const on=await setup(t);
  assert.equal((await on.invite('CA'+random(),false)).status,403);
  const page=await on.web('/judge');
  assert.equal(page.status,200);assert.match(page.body,/review code/i);
  assert.equal((await on.web('/api/judge/pair',{code:'12345678'},'','https://other.invalid')).status,403);
  for(let i=0;i<8;i++) assert.equal((await on.web('/api/judge/pair',{code:'12345678'})).status,403);
  assert.equal((await on.web('/api/judge/pair',{code:'12345678'})).status,429);
});
test('one plumber call pairs once, shows the revision and hears one confirmed web decision',opts,async t=>{
  const logs=t.mock.method(console,'info',()=>{});
  const {call,pair,decide,web,store}=await setup(t);
  const c=await call();
  assert.match(await c.say('The total is $180'),/180/);
  c.send({type:'interrupt'});
  assert.match(await c.say('Actually no wait, 280 not 180'),/280/);
  c.send({type:'interrupt'});
  assert.equal(await c.say('Yep'),'$280, yes?');
  const code=await c.confirm();
  const review=await pair(code);
  assert.equal(review.previousCents,18000);
  assert.equal(review.amountCents,28000);
  assert.equal((await web('/api/judge/pair',{code})).status,403);
  assert.notEqual((await decide(review.token,review.version,28000,'approve',false)).status,200);
  assert.notEqual((await decide(review.token,review.version,18000)).status,200);
  assert.notEqual((await decide(review.token,review.version-1,28000)).status,200);
  const heard=c.hear();
  const results=await Promise.all([decide(review.token,review.version,28000),decide(review.token,review.version,28000)]);
  assert.equal(results.filter(x=>x.status===200).length,1);
  assert.match(await heard,/approved.*\$280/i);
  assert.equal(store.queue('owner').calls.length,0);
  assert.equal(store.latest(),undefined);
  const log=JSON.stringify(logs.mock.calls.map(x=>x.arguments));
  assert.ok(!log.includes(code)&&!log.includes(review.token)&&!log.includes('Actually'));
});
test('an in-flight price correction immediately retires the paired web decision',opts,async t=>{
  let release!:(v:boolean)=>void, started!:()=>void;
  const gate=new Promise<boolean>(r=>release=r),pending=new Promise<void>(r=>started=r);
  const {call,pair,decide}=await setup(t,true,async text=>{if(text==='$320'){started();return gate;}return true;});
  const c=await call();await c.say('$180');
  const old=await pair(await c.confirm());
  const next=c.say('$320');
  await pending;
  assert.notEqual((await decide(old.token,old.version,18000)).status,200);
  release(true);
  assert.match(await next,/320/);
  const current=await pair(await c.confirm());
  assert.notEqual((await decide(old.token,old.version,18000)).status,200);
  const heard=c.hear();
  assert.equal((await decide(current.token,current.version,32000,'decline')).status,200);
  assert.match(await heard,/declined.*\$320/i);
});
test('pairing expires, disconnect invalidates access and simultaneous calls stay isolated',opts,async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {call,web,pair,decide}=await setup(t);
  const a=await call(),b=await call();
  await a.say('180');await b.say('320');
  const expired=await a.confirm();
  now+=121000;
  assert.equal((await web('/api/judge/pair',{code:expired})).status,403);
  const key=await pair(await b.confirm());
  assert.notEqual((await decide(key.token,key.version,18000)).status,200);
  b.ws.close(); await once(b.ws,'close');
  assert.notEqual((await decide(key.token,key.version,32000)).status,200);
});

test('judge assets are included by the container build context and runtime copy',async()=>{
  const {readFile}=await import('node:fs/promises');
  const docker=await readFile(new URL('../Dockerfile',import.meta.url),'utf8');
  const files=(await readFile(new URL('../.dockerignore',import.meta.url),'utf8')).split('\n');
  for(const file of ['judge.js','judge.css','judge.html']){
    assert.ok(files.includes('!public/'+file),file);
    assert.ok(docker.includes('public/'+file),file);
  }
});

const digits=(line:string)=>{
  const code=line.match(/(?:\d[ ,.-]+){7}\d/)?.[0].replace(/\D/g,'');
  assert.ok(code,'Expected the relay to issue a code');return code;
};
test('judge requires a configured proxy and limits failed codes by verified client',opts,async t=>{
  const db=new Store();t.after(()=>db.close());
  assert.throws(()=>voice(new Service(db),{origin,account,token,judge:true}),/TRUSTED_PROXY_IPS/);
  assert.throws(()=>voice(new Service(db),{origin,account,token,judge:true,trustedProxies:[]}),/TRUSTED_PROXY_IPS/);
  const {web,call}=await setup(t);const c=await call();await c.say('$180');const code=await c.confirm();
  const attempt=(peer:string,value:string)=>web('/api/judge/pair',{code:value},'',origin,peer);
  for(let i=0;i<8;i++) assert.equal((await attempt('192.0.2.'+(i+1)+', 198.51.100.44','00000000')).status,403);
  assert.equal((await attempt('192.0.2.111, 198.51.100.44',code)).status,429);
  assert.equal((await attempt('198.51.100.45',code)).status,200);
});
test('judge keeps a confirmed total on conversational asides and rotates access every time',opts,async t=>{
  const {call,pair,decide,web}=await setup(t);
  const c=await call();await c.say('$180');let code=await c.confirm();
  for(const line of ['okay','thank you','hello?','can you repeat the code','I did not hear those digits','Where should I enter it?','Just a moment please']){
    const old=await pair(code);
    if(line==='hello?') c.send({type:'interrupt'});
    const result=await c.say(line);
    assert.match(result,/\$180/,line);
    assert.equal((await decide(old.token,old.version,18000)).status,403);
    assert.equal((await web('/api/judge/pair',{code})).status,403);
    const next=digits(result);assert.notEqual(next,code);code=next;
  }
  const last=await pair(code);
  const correction=await c.say('Wait, it might be $235');
  assert.doesNotMatch(correction,/review code/);
  assert.equal((await decide(last.token,last.version,18000)).status,403);
  assert.doesNotMatch(await c.say('Yes'),/review code/);
});
test('a dropped partial retires the paired page immediately, explains the gap and replaces the code',opts,async t=>{
  const {call,pair,decide}=await setup(t);const c=await call();await c.say('$180');
  const old=await pair(await c.confirm());
  const hear=c.hear();
  c.send({type:'prompt',voicePrompt:'hello',last:false});
  await new Promise(r=>setTimeout(r,40));
  assert.equal((await decide(old.token,old.version,18000)).status,403);
  const reply=await Promise.race([hear,new Promise<string>(r=>setTimeout(()=>r('no recovery'),4000).unref())]);
  assert.match(reply,/missed|cut off|catch|incomplete|didn.t hear/i);
  assert.equal((await pair(digits(reply))).amountCents,18000);
});
test('a lost correction cannot silently reissue an old price, even after an interrupt',opts,async t=>{
  const {call,pair,decide}=await setup(t);
  const c=await call();await c.say('$180');const old=await pair(await c.confirm());
  const hear=c.hear();c.send({type:'interrupt'});
  c.send({type:'prompt',voicePrompt:'Actually, make it $3',last:false});
  c.send({type:'prompt',voicePrompt:'um',last:false});
  const result=await Promise.race([hear,new Promise<string>(r=>setTimeout(()=>r('no recovery'),4000).unref())]);
  assert.match(result,/total/i);assert.doesNotMatch(result,/review code/);
  assert.equal((await decide(old.token,old.version,18000)).status,403);
  assert.doesNotMatch(await c.say('Yes'),/review code/);
  assert.match(await c.say('$320'),/320/);assert.equal((await pair(await c.confirm())).amountCents,32000);
});
test('judge reads a clean quote during structured provider outage and keeps money strict',opts,async t=>{
  const {call,pair}=await setup(t,true,undefined,async()=>null);
  const c=await call();assert.doesNotMatch(await c.say('about 180'),/review code/);
  assert.match(await c.say('$180'),/\$180/);
  assert.equal((await pair(await c.confirm())).amountCents,18000);
});

test('scope uncertainty withdraws review even if it contains no digits',opts,async t=>{
  const {call,pair,decide}=await setup(t);
  for(const line of ['I forgot to include materials','I need to adjust that','That was too high','I made an error']){
    const c=await call();await c.say('$180');const old=await pair(await c.confirm());
    assert.doesNotMatch(await c.say(line),/review code/i,line);
    assert.equal((await decide(old.token,old.version,18000)).status,403);
    assert.doesNotMatch(await c.say('Yes'),/review code/i);
    c.ws.close();await once(c.ws,'close');
  }
});
test('non-price code and connection questions refresh the paired review without allowing a stale decision',opts,async t=>{
  const {call,pair,decide}=await setup(t);const c=await call();await c.say('$180');let code=await c.confirm();
  for(const text of ['One moment please','Can you say the code one more time?','Hold on a second','I am not able to hear you']){
    const old=await pair(code);
    const answer=await c.say(text);assert.match(answer,/review code/i,text);code=digits(answer);
    assert.equal((await decide(old.token,old.version,18000)).status,403);
  }
});

test('an interim correction followed by a non-price final question never reactivates the old review',opts,async t=>{
  const {call,pair,decide}=await setup(t);
  const c=await call();await c.say('$180');const old=await pair(await c.confirm());
  c.send({type:'prompt',voicePrompt:'Change the price to two hundred',last:false});
  const response=await c.say('Can you repeat the total?');
  assert.ok(!response.includes('review code'),'a lost price was re-offered');
  assert.equal((await decide(old.token,old.version,18000)).status,403);
  assert.doesNotMatch(await c.say('Yes'),/review code/);
});

test('review repro: a withdrawn or changed price must not be approvable',opts,async t=>{
  for(const words of ['Scrap that','Bump it up to a grand','Knock some off','Round it up a bit']){
    const {call,pair,decide}=await setup(t);
    const c=await call();
    await c.say('$180');
    await pair(await c.confirm());
    const reply=await c.say(words);
    const code=reply.match(/(?:\d[ ,.-]+){7}\d/)?.[0].replace(/\D/g,'');
    if(!code) continue;
    const review=await pair(code);
    assert.notEqual((await decide(review.token,review.version,18000)).status,200,words);
  }
});

test('judge suspends every unrecognised aside until a separate full readback, including an unfinished phrase',opts,async t=>{
  const {pair,call,decide}=await setup(t);
  const c=await call(); await c.say('$180');
  for(const line of ['Let me rethink that','I need to look at that again','Scrap that','round it']){
    const old=await pair(await c.confirm());
    const reply=line==='round it'?(c.send({type:'prompt',voicePrompt:line,last:false}),await c.hear()):await c.say(line);
    assert.match(reply,/180.*still.*total/i);
    assert.doesNotMatch(reply,/code/i);
    assert.equal((await decide(old.token,old.version,18000)).status,403);
  }
  const latest=await pair(await c.confirm());
  assert.equal(latest.amountCents,18000);
  assert.ok(latest.version>1);
});

test('review status notices revoked tabs, including a new code for every support question',opts,async t=>{
 const {web,pair,decide,call}=await setup(t);
 const c=await call();await c.say('$180');let code=await c.confirm();
 for(const q of ['The code is not working',"I don't see the page",'What was the total?']){
   const r=await pair(code);
   const status=()=>web('/api/judge/status',{},r.token);
   const current=await status();
   assert.equal(current.status,200);assert.deepEqual(JSON.parse(current.body),{active:true});
   const s=await c.say(q);code=digits(s);
   assert.equal((await status()).status,403);
   assert.equal((await decide(r.token,r.version,18000)).status,403);
   assert.match(s,/180/);
 }
});
test('five minutes is a hard cap regardless of new reviews',opts,async t=>{
 let now=Date.now();t.mock.method(Date,'now',()=>now);
 const {web,pair,call,decide}=await setup(t);
 const c=await call();await c.say('$180');let code=await c.confirm();
 for(let i=0;i<3;i++){now+=99000;code=digits(await c.say('okay'));}
 const r=await pair(code);now+=3001;
 assert.equal((await decide(r.token,r.version,18000)).status,403);
 assert.equal((await web('/api/judge/status',{},r.token)).status,403);
});
test('pairing buckets evict old failures and group IPv6 clients by network',{timeout:25000},async t=>{
 const {web,call}=await setup(t);
 const c=await call();await c.say('$180');const code=await c.confirm();
 const bad=(peer:string)=>web('/api/judge/pair',{code:'00000000'},'',origin,peer);
 for(let i=0;i<1024;i++)assert.equal((await bad('192.0.'+Math.floor(i/256)+'.'+(i%256))).status,403);
 assert.equal((await web('/api/judge/pair',{code},'',origin,'198.51.100.145')).status,200);
 for(let i=1;i<=8;i++)assert.equal((await bad('2001:db8:2::'+i)).status,403);
 assert.equal((await bad('2001:db8:2::ff')).status,429);
 assert.equal((await bad('2001:db8:3::ff')).status,403);
});
test('mobile steps keep their original accessible numbers',opts,async t=>{
 const {web}=await setup(t);
 assert.match((await web('/judge')).body,/data-step="2"[^>]*>Review the price/);
 assert.match((await web('/judge.css')).body,/content:\s*attr\(data-step\)/);
 assert.match((await web('/judge.js')).body,/post\('status'/);
});

test('a lost partial in the same frame batch as yes never issues a review code',opts,async t=>{
  const {call}=await setup(t);
  const c=await call();await c.say('$180');
  const first=c.hear();
  // One TCP write makes both messages visible before promise continuations.
  (c.ws as unknown as {_socket:import("node:net").Socket})._socket.cork();
  c.send({type:'prompt',voicePrompt:'Yes',last:true});
  c.send({type:'prompt',voicePrompt:'Scrap that',last:false});
  (c.ws as unknown as {_socket:import("node:net").Socket})._socket.uncork();
  const reply=await first;
  assert.doesNotMatch(reply,/review code/i);
  assert.match(reply,/total/);
  assert.match(await c.say('$355'),/355/);
});

test('judge rejects 120 revoked capabilities across repeated withdrawals and replacement totals',{timeout:20000},async t=>{
  t.mock.method(console,'info',()=>{});
  const {call,pair,decide}=await setup(t);
  for(let i=0;i<6;i++){
    const c=await call();
    for(let j=0;j<20;j++){
      const n=131+i*20+j;
      assert.match(await c.say('$'+n),new RegExp(''+n));
      const r=await pair(await c.confirm());
      const changed=await c.say(['Let me check that','Can we redo this','Scratch the last one','Add some for travel','Hold the quote'][j%5]!);
      assert.doesNotMatch(changed,/review code/i);
      assert.equal((await decide(r.token,r.version,n*100)).status,403);
    }
    const total=410+i;await c.say('$'+total);
    const r=await pair(await c.confirm());
    assert.equal(r.amountCents,total*100);
    assert.equal((await decide(r.token,r.version,(total-1)*100)).status,403);
    assert.equal((await decide(r.token,r.version,total*100)).status,200);
    c.ws.close();await once(c.ws,'close');
  }
});

test('an unfinished change while reconfirming cannot turn a late yes into a code',opts,async t=>{
  const {call,pair,decide}=await setup(t);
  const c=await call();await c.say('$180');const r=await pair(await c.confirm());
  assert.match(await c.say('Scrap that'),/still your total/);
  c.send({type:'prompt',voicePrompt:'Make that $4',last:false});
  assert.doesNotMatch(await c.say('Yes'),/review code/);
  assert.equal((await decide(r.token,r.version,18000)).status,403);
  assert.match(await c.say('$425'),/425/);
  c.send({type:'prompt',voicePrompt:'yes',last:false});
  assert.equal((await pair(await c.confirm())).amountCents,42500);
});

test('complete acknowledgements issue fresh codes while unfinished speech revokes paired pages',opts,async t=>{
  const {call,pair,web,decide}=await setup(t);
  const c=await call();
  await c.say('$280');
  let code=await c.confirm();
  for(const line of ['Got it','Yep','Uh-huh',"I'm entering it now"]){
    const old=await pair(code);
    const reply=await c.say(line);
    assert.match(reply,/\$280/);
    assert.equal((await decide(old.token,old.version,28000)).status,403);
    assert.equal((await web('/api/judge/pair',{code})).status,403);
    const next=digits(reply);
    assert.notEqual(next,code);
    code=next;
  }
  const last=await pair(code);
  const heard=c.hear();
  c.send({type:'prompt',last:false,voicePrompt:'Got it'});
  const processed=once(c.ws,'pong');
  c.ws.ping();await processed;
  assert.equal((await decide(last.token,last.version,28000)).status,403);
  const question=await heard;
  assert.match(question,/\$280.*yes or no/);
  assert.doesNotMatch(question,/review code/i);
  const fresh=await pair(await c.confirm());
  assert.equal(fresh.amountCents,28000);
});
