import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Service} from '../src/service.js';
import {Store} from '../src/store.js';
import {proposalModel, type Proposer} from '../src/proposals.js';

const proposed=(action:string,evidence:string,priceText:string|null=null)=>({action,evidence,priceText,uncertain:false});
test('structured provider restricts actions to the phase, sends no stored history and fails closed',async t=>{
  const warnings=t.mock.method(console,'warn',()=>{});
  const line='Actually, make it $280';
  const valid=proposed('QUOTE',line,'$280');
  const bodies:Record<string,any>[]=[];
  let answer:unknown=valid;
  const stub=t.mock.method(globalThis,'fetch',async (_:string,init:RequestInit)=>{
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(answer)}}]});
  });
  const store=new Store(); t.after(()=>store.close());
  const svc=new Service(store,undefined,undefined,proposalModel('synthetic','  '));
  const id=store.create();
  const q=await svc.speech(id,'one',line);
  assert.equal(q.state.status,'confirming');
  const body=bodies[0]!;
  assert.equal(body.store,false);
  assert.equal(body.model,'gpt-6-luna');
  assert.equal(body.messages.length,2);
  assert.equal(body.messages[1].content,line);
  assert.equal(body.response_format.type,'json_schema');
  assert.equal(body.response_format.json_schema.strict,true);
  const schema=body.response_format.json_schema.schema;
  assert.equal(schema.additionalProperties,false);
  assert.ok(schema.properties.action.enum.includes('QUOTE'));
  assert.ok(!schema.properties.action.enum.includes('APPROVE'));
  for(const bad of [{...valid,priceText:'$180'},{...valid,uncertain:true},{...valid,amount:280},{...valid,action:'APPROVE'},
    {...valid,evidence:'wrong'},null,42,'not an action']){
    answer=bad;
    assert.equal((await svc.speech(store.create(),'turn',line)).state.amountCents,null);
  }
  stub.mock.mockImplementation(async()=>{throw new Error('private speech '+line);});
  assert.equal((await svc.speech(store.create(),'turn',line)).state.status,'collecting');
  assert.ok(warnings.mock.callCount()>0);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(c=>c.arguments)),/private speech|280|synthetic/);
});

test('the price must agree with the full spoken total, followed by a separate confirmation',async t=>{
  const store=new Store(); t.after(()=>store.close());
  let span='180';
  const svc=new Service(store,undefined,undefined,async ({text})=>proposed('QUOTE',text,span));
  const id=store.create();
  for(const [i,line] of ['about 180','180 plus tax','180 next week and 200 now','280 not 180','one eighty','180 per hour'].entries()){
    const {state}=await svc.speech(id,'bad'+i,line);
    assert.equal(state.amountCents,null,line);
  }
  const first=await svc.speech(id,'a','180 dollars');
  assert.equal(first.state.status,'confirming');
  await svc.speech(id,'b','Exactly');
  span='280';
  const revised=await svc.speech(id,'c','Actually no wait, 280 not 180');
  assert.equal(revised.state.amountCents,28000);
  assert.equal(revised.state.status,'confirming');
  assert.throws(()=>svc.decision(id,'stale',first.state.version,'approve'));
  const final=await svc.speech(id,'d','That sounds right');
  assert.equal(final.state.status,'pending');
  assert.throws(()=>svc.decision(id,'stale2',first.state.version,'approve'));
});

async function scenario(propose:Proposer){
  const store=new Store();
  const svc=new Service(store,undefined,undefined,propose);
  const r=svc.store.repairs;
  let c=(await r.action('owner',{action:'start'})).cases[0]!;
  async function say(text:string){
    c=(await r.action('owner',{action:'turn',id:c.id,revision:c.revision,text})).cases[0]!;
    return c.state;
  }
  return {store,say};
}
test('structured actions assist the whole repair, including evidence inside a safe time preference',async t=>{
  const phases:string[]=[];
  const actions=['ISSUE','CONTAINED','CONSENT','QUOTE','CONFIRM_PRICE','APPROVE','CONFIRM_DECISION','AFTERNOON','BOOK','FINISHED','RESOLVED'];
  const {store,say}=await scenario(async({phase,text})=>{
    phases.push(phase);
    const action=actions[phases.length-1]!;
    return proposed(action,action==='AFTERNOON'?'afternoon':text,action==='QUOTE'?'$280':null);
  });
  t.after(()=>store.close());
  for(const text of ['My kitchen sink leaks','Small drip','Absolutely','$280','Exactly','I would like to approve that','Yes, approve it']) await say(text);
  const slot=await say('For my schedule, the afternoon would work best for me');
  assert.equal(slot.phase,'slot');
  assert.match(slot.proposedSlot!,/2 to 4 PM/);
  await say('Perfect, thank you');
  await say('We finished the repair');
  assert.equal((await say('Yes, all fixed')).outcome,'resolved');
  assert.deepEqual(phases,['intake','safety','permission','quote','quote','decision','confirm','availability','slot','report','verify']);
});
test('proposals cannot hide a hazard, grant conditional consent or approve by extracting a substring',async t=>{
  for(const [phase,text] of [['safety','Small drip and water is near an outlet'],['permission','Yes but only if it is 200'],
    ['decision','Do not approve it'],['confirm','Yes but only if it is 200'],['availability','Not the afternoon, it is unsafe']] as const){
    const {store,say}=await scenario(async({phase,text})=>{
      const action=({intake:'ISSUE',safety:'CONTAINED',permission:'CONSENT',decision:'APPROVE',confirm:'CONFIRM_DECISION',
        availability:'AFTERNOON',quote:text.includes('$')?'QUOTE':'CONFIRM_PRICE'} as Record<string,string>)[phase]!;
      return proposed(action,phase==='availability'?'afternoon':text,text.includes('$')?'$280':null);
    });
    t.after(()=>store.close());
    const stages=['safety','permission','quote','quote','decision','confirm','availability'];
    const lines=['My kitchen sink leaks','Small drip','Yes','$280','Yes','Approve','Yes'];
    for(const line of lines.slice(0,stages.indexOf(phase)+1)) await say(line);
    const state=await say(text);
    assert.equal(state.phase==='slot',false);
    if(phase==='safety'||phase==='availability') assert.equal(state.outcome,'Possible hazard');
    else if(phase==='permission') assert.equal(state.permission,false);
    else {assert.equal(state.quote.status,'pending');assert.equal(state.decision,null);}
  }
});
test('a conflicting model decision never changes a decline into an approval',async t=>{
  const {store,say}=await scenario(async({phase,text})=>proposed(
    phase==='decision'?'APPROVE':phase==='quote'?(text.includes('$')?'QUOTE':'CONFIRM_PRICE'):
    phase==='intake'?'ISSUE':phase==='safety'?'CONTAINED':'CONSENT',text,text.includes('$')?'$280':null));
  t.after(()=>store.close());
  for(const line of ['My kitchen sink leaks','Small drip','Yes','$280','Yes']) await say(line);
  const state=await say('Decline');
  assert.equal(state.phase,'decision');
  assert.equal(state.quote.status,'pending');
  assert.equal(state.decision,null);
});

test('a delayed confirmation cannot beat an in-flight correction on the same repair revision',async t=>{
  let confirm!:()=>void,correct!:()=>void;
  const held=new Promise<void>(r=>confirm=r),correcting=new Promise<void>(r=>correct=r);
  const {store,say}=await scenario(async({phase,text})=>{
    if(text==='Exactly') await held;
    if(text==='$280') await correcting;
    const action=phase==='quote'?(text==='Exactly'?'CONFIRM_PRICE':'QUOTE'):
      phase==='intake'?'ISSUE':phase==='safety'?'CONTAINED':'CONSENT';
    return proposed(action,text,action==='QUOTE'?text:null);
  });
  t.after(()=>store.close());
  for(const text of ['My kitchen sink leaks','Small drip','Yes','$180']) await say(text);
  const earlier=say('Exactly'),later=say('$280');
  confirm();
  const first=await Promise.allSettled([earlier]);
  correct();
  const second=await Promise.allSettled([later]);
  assert.equal(first[0]!.status,'rejected');
  assert.equal(second[0]!.status,'fulfilled');
  const state=store.repairs.list('owner').cases[0]!.state;
  assert.equal(state.quote.amountCents,28000);
  assert.equal(state.quote.status,'confirming');
  assert.equal(state.role,'plumber');
});

test('a scoped work report can use verbatim evidence only inside neutral context',async t=>{
  for(const [line,moved] of [
    ['Reporting back from the job, the repair is finished, thanks.',true],
    ['Before I say the repair is finished, check the leak.',false],
    ['Reporting back from the job, the repair is finished if the part arrives.',false],
    ['Reporting back from the job, the repair is finished but there are sparks.',false],
    ['Reporting back from the job, the repair is finished for an extra $45.',false],
  ] as const){
    const actions=['ISSUE','CONTAINED','CONSENT','QUOTE','CONFIRM_PRICE','APPROVE','APPROVE','MORNING','BOOK','FINISHED'];
    const {store,say}=await scenario(async({text,phase})=>proposed(actions.shift()!,
      phase==='report'?'the repair is finished':text,phase==='quote'&&text==='$280'?text:null));
    t.after(()=>store.close());
    for(const msg of ['My kitchen sink leaks','Small drip','Yes','$280','Yes','Approve','Yes, approve it','Morning','Yes']) await say(msg);
    const result=await say(line);
    assert.equal(result.workReported,moved,line);
    assert.equal(result.tenantConfirmed,false);
    if(line.includes('sparks')) assert.equal(result.outcome,'Possible hazard');
  }
});

test('an unfinished or ambiguous correction also blocks an earlier confirmation while the provider waits',async t=>{
  let resume!:()=>void,finish!:()=>void;
  const first=new Promise<void>(r=>resume=r),second=new Promise<void>(r=>finish=r);
  const {store,say}=await scenario(async({phase,text})=>{
    if(text==='Exactly') await first;
    if(text==='No, wait, maybe $290') {await second;return proposed('UNKNOWN',text);}
    return proposed(phase==='intake'?'ISSUE':phase==='safety'?'CONTAINED':phase==='permission'?'CONSENT':
      text==='$180'?'QUOTE':'CONFIRM_PRICE',text,text==='$180'?text:null);
  });
  t.after(()=>store.close());
  for(const text of ['My kitchen sink leaks','Small drip','Yes','$180']) await say(text);
  const a=say('Exactly'),b=say('No, wait, maybe $290');
  resume();
  const earlier=await Promise.allSettled([a]);
  finish();
  const correction=await Promise.allSettled([b]);
  assert.equal(earlier[0]!.status,'rejected');
  assert.equal(correction[0]!.status,'fulfilled');
  const active=store.repairs.list('owner').cases[0]!.state;
  assert.equal(active.role,'plumber');
  assert.equal(active.quote.amountCents,null);
});

for(const [kind,phrase,count,outcome] of [
  ['CONSENT','You have my blessing to share it',2,'Quote request declined by tenant'],
  ['BOOK','Sounds great, count me in',8,'Tenant declined the proposed time']
] as const) test('a no to an assisted '+kind+' question stays a refusal',async t=>{
  const {store,say}=await scenario(async({text})=>text===phrase?proposed(kind,text):null);
  t.after(()=>store.close());
  const path=['My kitchen sink is leaking','contained drip','yes','$280','yes','approve','yes','tomorrow morning'];
  for(const text of path.slice(0,count))await say(text);
  assert.equal((await say(phrase)).readback?.kind,kind);
  const declined=await say('No');
  assert.equal(declined.status,'escalated');
  assert.equal(declined.outcome,outcome);
  if(kind==='CONSENT')assert.equal(declined.permission,false);
  assert.equal(declined.bookedSlot,null);
  await assert.rejects(say('Yes'));
});

test('a complete replacement after a dropped fragment can be read back during an outage, never inherited',async t=>{
  const store=new Store();t.after(()=>store.close());
  const service=new Service(store,undefined,undefined,async()=>null);
  const id=store.create();
  await service.speech(id,'start','$180');
  const old=await service.speech(id,'yes','Yes');
  service.interrupt(id,true);
  assert.equal(store.read(id).state.amountCents,null);
  const result=await service.speech(id,'change','Actually make that $280');
  assert.equal(result.state.status,'confirming');
  assert.equal(result.state.amountCents,28000);
  assert.match(result.state.events.at(-1)!.text,/280.*correct/);
  assert.throws(()=>service.decision(id,'early',result.state.version,'approve'));
  await service.speech(id,'again','Yes');
  assert.throws(()=>service.decision(id,'old',old.state.version,'approve'));
  assert.equal(store.read(id).state.status,'pending');
  for(const text of ['Yes','Yes, I confirm $180','Actually $280 plus tax','about $280']){
    const other=store.create();
    await service.speech(other,'first','$180');
    service.interrupt(other,true);
    const {state}=await service.speech(other,'fragment',text);
    assert.equal(state.amountCents,null,text);
    assert.equal(state.status,'collecting',text);
  }
  const fresh=await service.speech(store.create(),'orphan','Actually make that $280');
  assert.equal(fresh.state.amountCents,null);
});
test('a complete new price after a partial on the repair line still requires its own yes in fallback mode',async t=>{
  const {store,say}=await scenario(async()=>null);t.after(()=>store.close());
  for(const text of ['My kitchen sink leaks','contained drip','yes','$180'])await say(text);
  const r=store.repairs;
  let c=r.list('owner').cases[0]!;
  r.fragment({owner:'owner',id:c.id,revision:c.revision},false);
  c=r.list('owner').cases[0]!;
  assert.equal(c.state.quote.amountCents,null);
  for(const text of ['Actually make that $280','Yes']){
    c=(await r.action('owner',{action:'turn',text,id:c.id,revision:c.revision})).cases[0]!;
    assert.equal(c.state.quote.amountCents,28000);
    assert.equal(c.state.role,text==='Yes'?'owner':'plumber');
    assert.equal(c.state.quote.status,text==='Yes'?'pending':'confirming');
  }
});
