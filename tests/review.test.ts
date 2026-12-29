import assert from 'node:assert/strict';
import {test} from 'node:test';
import {initial, turn, decide} from '../src/domain.js';
import {startCase, speak, greetingFor, interruptCase} from '../src/coordinator.js';
import {Store} from '../src/store.js';
import {openAI, scopeModel, intakeIntent} from '../src/service.js';

const script=['My kitchen sink is leaking','Contained drip','Yes, request a quote','$180','Actually $280','Yes','Approve','Yes'];
function caseAt(count:number){
  const c=startCase();
  for(const line of script.slice(0,count)) speak(c,line);
  return c;
}
test('stacked corrections retire the first approval even after an old confirmation',()=>{
  for(const line of ['Sorry, actually make that two hundred and eighty dollars','No, actually make that $280','Actually, no, make it $280']){
    const q=initial('review');
    for(const speech of ['A hundred and eighty dollars','Yes']) turn(q,speech);
    assert.equal(q.status,'pending');
    const retired=q.version;
    turn(q,line);
    assert.equal(q.amountCents,28000);
    assert.throws(()=>decide(q,retired,'approve'));
    turn(q,'Yes, I confirm $180');
    assert.equal(q.amountCents,28000);
    assert.throws(()=>decide(q,q.version,'approve'));
    turn(q,'Yes');
    assert.throws(()=>decide(q,retired,'approve'));
    decide(q,q.version,'approve');
    assert.equal(q.events.at(-1)?.amountCents,28000);
  }
});
test('identity questions preserve pending review and genuine transfer requests halt the workflow',()=>{
  const q=initial('identity');
  for(const line of ['$180','Actually, $280','yes','Are you a real person?']) turn(q,line);
  assert.match(q.events.at(-1)!.text,/automated assistant.*\$280/i);
  assert.equal(q.status,'pending');
  assert.equal(q.version,2);
  turn(q,'I want to speak to a human');
  assert.throws(()=>decide(q,2,'approve'));
  const c=caseAt(6);
  assert.match(speak(c,'Are you a real person?'),/automated assistant/i);
  assert.equal(c.status,'active');
  speak(c,'Please transfer me to a real person');
  assert.equal(c.outcome,'Human assistance requested');
});
test('interrupted consent and price ask briefly and require a fresh answer',()=>{
  const c=caseAt(2);
  interruptCase(c);
  const question=speak(c,'Yes');
  assert.match(question,/May I share.*quote/i);
  assert.ok(question.length<=80);
  assert.equal(c.permission,false);
  speak(c,'yes');
  speak(c,'$280');
  interruptCase(c);
  assert.match(speak(c,'yes'),/^\$280, yes\?$/);
  assert.equal(c.quote.status,'confirming');
  speak(c,'yes');
  assert.equal(c.role,'owner');
});
test('interrupted owner draft needs a fresh choice and confirmation without a three-yes dead end',()=>{
  const c=caseAt(7);
  for(let i=0;i<3;i++){
    interruptCase(c);
    const prompt=speak(c,'Yes');
    assert.match(prompt,/approve or decline.*\$280/i);
    assert.ok(prompt.length<80);
    assert.equal(c.status,'active');
    assert.equal(c.decision,null);
    assert.equal(c.quote.status,'pending');
  }
  speak(c,'Approve');
  assert.equal(c.quote.status,'pending');
  speak(c,'Yes');
  assert.equal(c.quote.status,'approved');
});
test('repeated cutoffs end safely instead of looping on the same prompt',()=>{
  for(const step of [2,5,7]){
    const c=caseAt(step);
    for(let i=0;i<5&&c.status==='active';i++){
      interruptCase(c);
      speak(c,'yes');
    }
    assert.equal(c.status,'escalated');
    assert.notEqual(c.quote.status,'approved');
    if(step===2) assert.equal(c.permission,false);
    if(step===5) assert.equal(c.quote.status,'confirming');
  }
});
test('Central midnight renews unoffered dates and rejects tampered decision evidence',t=>{
  let now=Date.parse('2026-12-29T05:59:00Z');
  t.mock.method(Date,'now',()=>now);
  const c=caseAt(8);
  assert.equal(c.visitDate,'2026-12-29');
  now+=120000;
  const altered=structuredClone(c);
  altered.decisionCents=18000;
  speak(altered,'Morning');
  assert.equal(altered.status,'escalated');
  assert.match(greetingFor(c),/December 30/);
  assert.match(speak(c,'Morning'),/December 30/);
  assert.equal(c.role,'schedule');
  assert.equal(c.status,'active');
  assert.equal(c.visitDate,'2026-12-30');
  assert.equal(c.proposedSlot,null);
  speak(c,'Afternoon');
  assert.match(c.proposedSlot!,/December 30.*2 to 4/);
});
test('expired tenant offer returns to the authorized plumber and cannot book from stale yes',async t=>{
  let now=Date.parse('2027-01-01T05:59:00Z');
  t.mock.method(Date,'now',()=>now);
  const store=new Store();
  t.after(()=>store.close());
  const r=store.repairs;
  let c=(await r.action('operator',{action:'start'})).cases[0]!;
  async function say(text:string){
    c=(await r.action('operator',{id:c.id,revision:c.revision,action:'turn',text})).cases[0]!;
  }
  for(const text of [...script,'Morning']) await say(text);
  assert.equal(c.state.role,'booking');
  now+=120000;
  await say('Yes, book it');
  assert.equal(c.state.status,'active');
  assert.equal(c.state.role,'schedule');
  assert.equal(c.state.quote.status,'approved');
  assert.equal(c.state.proposedSlot,null);
  assert.equal(c.state.bookedSlot,null);
  assert.equal(c.state.visitDate,'2027-01-02');
  assert.match(c.events.at(-1)!.text,/January 2, 2027.*morning.*afternoon/);
  await say('Afternoon');
  await say('Yes');
  assert.match(c.state.bookedSlot!,/January 2.*2 to 4/);
});
test('blank model uses the shared default for all classifiers',async t=>{
  const requests:{model:string;reasoning_effort:string}[]=[];
  t.mock.method(globalThis,'fetch',async (_:string,init:RequestInit)=>{
    requests.push(JSON.parse(String(init.body)));
    return Response.json({choices:[{message:{content:['TOTAL','UNKNOWN','ALL_IN'][requests.length-1]}}]});
  });
  assert.equal(await openAI('local',' ')('$280'),true);
  assert.equal(await intakeIntent('local','')('dripping'),'UNKNOWN');
  assert.equal(await scopeModel('local','\t')('all in'),'ALL_IN');
  assert.equal(requests.length,3);
  for(const body of requests){
    assert.equal(body.model,'gpt-6-luna');
    assert.equal(body.reasoning_effort,'none');
  }
});
test('classifier failures emit sanitized diagnostics and never authorize',async t=>{
  const warn=t.mock.method(console,'warn',()=>{});
  const privateText='private example phone 123456789';
  const mock=t.mock.method(globalThis,'fetch',async()=>new Response(privateText,{status:429}));
  const intent=intakeIntent('fake-key');
  assert.equal(await intent(privateText),'UNKNOWN');
  mock.mock.mockImplementation(async()=>{throw new Error(privateText);});
  assert.equal(await openAI('fake-key')(privateText),false);
  mock.mock.mockImplementation(async()=>Response.json({choices:[{message:{content:privateText}}]}));
  assert.equal(await intent(privateText),'UNKNOWN');
  mock.mock.mockImplementation(async()=>Response.json({}));
  assert.equal(await intent(privateText),'UNKNOWN');
  const log=JSON.stringify(warn.mock.calls.map(c=>c.arguments));
  assert.equal(warn.mock.callCount(),4);
  assert.match(log,/classifier.*429/);
  assert.doesNotMatch(log,/private|example|123456789|fake-key/);
});

test('an old confirmation after a withdrawn correction cannot recreate a review',()=>{
  const state=initial('retired');
  for(const line of ['$180','Yes','Actually $280','No, wait', 'Yes, I confirm $180','Yes']) turn(state,line);
  assert.equal(state.status,'collecting');
  assert.equal(state.amountCents,null);
  assert.throws(()=>decide(state,state.version,'approve'));
});

test('a repair interruption during a price check retires the last unconfirmed amount',async t=>{
  const store=new Store();
  t.after(()=>store.close());
  const r=store.repairs;
  let c=(await r.action('operator',{action:'start'})).cases[0]!;
  const act=async (action:string,text?:string)=>{
    c=(await r.action('operator',{id:c.id,revision:c.revision,action,text})).cases[0]!;
  };
  for(const line of script.slice(0,4)) await act('turn',line);
  let release!:(yes:boolean)=>void;
  r.classify=async()=>new Promise<boolean>(resolve=>{release=resolve;});
  const correction=act('turn','Actually $280');
  await act('interrupt');
  release(true);
  await assert.rejects(correction,{status:409});
  await act('turn','yes');
  await act('turn','yes');
  assert.equal(c.state.role,'plumber');
  assert.equal(c.state.quote.amountCents,null);
  assert.equal(c.state.quote.status,'collecting');
});

test('a concurrent yes cannot race a pending plumber correction',async t=>{
  const store=new Store();
  t.after(()=>store.close());
  const r=store.repairs;
  let c=(await r.action('operator',{action:'start'})).cases[0]!;
  const act=(text:string)=>r.action('operator',{id:c.id,revision:c.revision,action:'turn',text});
  for(const line of script.slice(0,4)) c=(await act(line)).cases[0]!;
  let release!:(yes:boolean)=>void;
  r.classify=()=>new Promise<boolean>(resolve=>{release=resolve;});
  const correction=act('Actually $280');
  await assert.rejects(act('Yes'),{status:409});
  release(true);
  c=(await correction).cases[0]!;
  assert.equal(c.state.quote.amountCents,28000);
  assert.equal(c.state.quote.status,'confirming');
  assert.equal(c.state.role,'plumber');
});
