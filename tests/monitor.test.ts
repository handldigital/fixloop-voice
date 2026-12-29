import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { Monitor } from '../src/monitor.js';

const account = 'AC'+'1'.repeat(32), key = 'SK'+'2'.repeat(32), denyApp = 'AP'+'3'.repeat(32);
const sid = 'CA'+'4'.repeat(32), streamSid = 'MZ'+'5'.repeat(32);
const owner = 'test-owner', session = 'session-1', repair = 'repair-1';
const monitor = (app?:string) => new Monitor(account, key, 'synthetic-unit-test-key', owner, app);

// In-memory sockets only. Drive the real audio validation and freshness checks.
class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  frames: string[] = [];
  close() { this.readyState = 3; this.emit('close'); }
  send(body:string) { this.frames.push(body); }
  input(event:object) { this.emit('message',Buffer.from(JSON.stringify(event)),false); }
  ws() { return this as unknown as WebSocket; }
}
function setup() {
  const m = monitor();
  const id = m.begin(repair,sid,'plumber');
  const command = (action:string,who=session,identity?:string) => m.command(owner,who,{action,id,identity});
  const { identity } = command('register');
  const { ticket } = command('listen');
  assert.ok(ticket && identity);
  const sink = new Socket();
  const source = new Socket();
  const listen = () => m.subscribe(sink.ws(),ticket,session);
  const take = () => command('takeover',session,identity);
  function stream() {
    m.audio.attach(source.ws());
    source.input({event:'start',streamSid,start:{
      accountSid:account,callSid:sid,streamSid,tracks:['inbound','outbound'],customParameters:{monitor:id},
      mediaFormat:{encoding:'audio/x-mulaw',sampleRate:8000,channels:1}
    }});
    source.input({event:'media',streamSid,media:{track:'inbound',payload:'AA=='}});
    assert.equal(sink.frames.length,1);
  }
  return { m,id,command,ticket,identity,sink,source,listen,stream,take };
}

test('monitor grants carry a server-generated identity and only the configured application',()=>{
  for(const app of [undefined,denyApp]){
    const m=monitor(app);
    const {token,identity}=m.command(owner,session,{action:'register',identity:'attacker',outgoingApplicationSid:'other'});
    assert.ok(token && identity);
    assert.match(identity,/^fixloop_[a-f0-9]{36}$/);
    const jwt=JSON.parse(Buffer.from(token.split('.')[1]!,'base64url').toString());
    assert.equal(jwt.grants.identity,identity);
    assert.equal(jwt.grants.voice.incoming.allow,true);
    assert.deepEqual(jwt.grants.voice.outgoing,app ? {application_sid:app} : undefined);
    assert.equal(jwt.exp-jwt.iat,300);
    assert.throws(()=>m.command('other',session,{action:'register'}),{status:403});
    assert.throws(()=>m.command(owner,'',{action:'register'}),{status:403});
    assert.throws(()=>m.status('other'),{status:403});
    assert.throws(()=>m.command(owner,session,null),{status:400});
  }
  assert.throws(()=>monitor('invalid'));
  assert.throws(()=>monitor().begin(repair,sid,'owner'),{status:403});
});

test('listening and takeover require an open, fresh audio stream in the registered session',()=>{
  const {m,id,listen,command,ticket,identity,sink,stream,take}=setup();
  const status=()=>m.status(owner).calls[0]!;
  assert.deepEqual(status(),{id,speakingAs:'plumber',phase:'available'});
  assert.throws(()=>m.subscribe(new Socket().ws(),ticket,'another'),{status:403});
  assert.throws(()=>m.bind(repair,'wrong',()=>{}),{status:409});
  assert.throws(take,{status:403});
  listen();
  assert.throws(listen,{status:403});
  assert.throws(()=>command('listen'),{status:409});
  assert.throws(take,{status:409});
  stream();
  assert.equal(status().phase,'listening');
  assert.throws(take,{status:409});
  let ends=0;
  m.bind(repair,sid,()=>{ends++;});
  assert.throws(()=>command('takeover',session,'arbitrary'),{status:403});
  assert.throws(()=>command('takeover','another',identity),{status:403});
  assert.equal(m.handoff(repair,sid),null);
  assert.equal(ends,0);
  assert.deepEqual(take(),{ok:true});
  assert.equal(status().phase,'transferring');
  assert.throws(()=>command('register'),{status:409});
  assert.throws(take,{status:409});
  assert.equal(ends,1);
  m.finish(repair);
  assert.equal(sink.readyState,3);
  assert.equal(m.handoff('wrong',sid),null);
  assert.equal(m.handoff(repair,'wrong'),null);
  assert.deepEqual(m.handoff(repair,sid),{id,identity});
  assert.equal(m.handoff(repair,sid),null);
  assert.equal(status().phase,'complete');
});

test('a signed action arriving before relay close still consumes the transfer exactly once',()=>{
  const {m,id,identity,listen,stream,take}=setup();
  listen(); stream();
  m.bind(repair,sid,()=>{});
  take();
  assert.deepEqual(m.handoff(repair,sid),{id,identity});
  m.finish(repair);
  assert.equal(m.handoff(repair,sid),null);
});

test('a failed disconnect cannot authorize a transfer or a second attempt on a stale call',()=>{
  const {m,listen,stream,take,sink,source}=setup();
  listen(); stream();
  m.bind(repair,sid,()=>{throw new Error('call ended');});
  assert.throws(take,{status:409});
  assert.equal(sink.readyState,3);
  assert.equal(source.readyState,3);
  assert.equal(m.handoff(repair,sid),null);
  assert.throws(take,{status:409});
});

test('logout revokes invitations, listeners and pending handoffs',()=>{
  for(const step of ['invite','listening','transferring']){
    const {m,listen,stream,sink,take}=setup();
    m.bind(repair,sid,()=>{});
    if(step!=='invite'){listen();stream();}
    if(step==='transferring') take();
    m.logout(session);
    if(step==='invite') assert.throws(listen,{status:403});
    else assert.equal(sink.readyState,3);
    assert.equal(m.handoff(repair,sid),null);
    assert.throws(take);
    m.finish(repair);
  }
});

test('listener tickets, media activity, transfer windows and registration capacity are bounded',t=>{
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  const stale=setup();
  now+=10_001;
  assert.throws(stale.listen,{status:403});
  stale.m.finish(repair);
  const quiet=setup();
  quiet.m.bind(repair,sid,()=>{});
  quiet.listen(); quiet.stream();
  now+=2_001;
  assert.throws(quiet.take,{status:409});
  quiet.m.finish(repair);
  const late=setup();
  late.m.bind(repair,sid,()=>{});
  late.listen(); late.stream(); late.take();
  now+=15_001;
  assert.equal(late.m.handoff(repair,sid),null);
  assert.deepEqual(late.m.status(owner).calls,[]);
  const limited=monitor();
  for(let i=0;i<50;i++) limited.command(owner,'user-'+i,{action:'register'});
  assert.throws(()=>limited.command(owner,'extra',{action:'register'}),{status:429});
  now+=300_001;
  assert.ok(limited.command(owner,'extra',{action:'register'}).identity);
  for(let i=1;i<6;i++) limited.command(owner,'extra',{action:'register'});
  assert.throws(()=>limited.command(owner,'extra',{action:'register'}),{status:429});
});
