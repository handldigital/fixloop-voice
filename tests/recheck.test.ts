import {test} from 'node:test';
import assert from 'node:assert/strict';
import {speak,startCase,interruptCase,type Case} from '../src/coordinator.js';
import {guidedReply,suggestion,type Proposer} from '../src/proposals.js';
import {Service} from '../src/service.js';
import {Store} from '../src/store.js';
import {initial,turn,parse} from '../src/domain.js';
import {resolved} from '../src/answers.js';
const steps=['My kitchen sink leaks','Small drip','Yes','$180','Actually $280','Exactly','Approve','Yes','Morning','That works great','Repair completed'];
function at(step:number){
  const c=startCase();
  for(const text of steps.slice(0,step)) speak(c,text);
  assert.equal(c.status,'active');
  return c;
}
const propose=async(c:Case,text:string,action:string,evidence=text)=>{
  const p=await suggestion(async()=>({action,evidence,priceText:null,uncertain:false}),{text,phase:c.phase,role:c.role});
  return guidedReply(c,text,{},undefined,p);
};
test('verify preserves negative pauses and asks about unpunctuated ambiguous speech',async()=>{
  for(const text of ['No, leaking','No, dripping','No. Still dripping','No — leaking','No...dripping','No! Leaking now','no leaking','no dripping']){
    const c=at(11);
    const answer=await propose(c,text,'RESOLVED');
    assert.equal(c.tenantConfirmed,false,text);
    assert.notEqual(c.status,'complete',text);
    assert.equal(resolved(text.toLowerCase()),false,text);
    if(text.startsWith('no ')){
      assert.equal(c.status,'active');
      assert.match(answer,/yes or no/i);
      speak(c,'No');
      assert.equal(c.tenantConfirmed,false);
    }
  }
  const c=at(11);
  speak(c,'no leaking');speak(c,'Yes');
  assert.equal(c.tenantConfirmed,true);
  for(const line of ['No, it isn’t leaking anymore','Yes, no leak now','No more dripping']) {
    const valid=at(11);speak(valid,line);assert.equal(valid.tenantConfirmed,true,line);
  }
});
test('harmless safety descriptions receive one clarification while actual danger ends immediately',async()=>{
  for(const line of ["It's only dripping slowly",'A few drops, nothing serious','There are a few drops on the towel']){
    const c=at(1); const reply=speak(c,line);
    assert.equal(c.status,'active',line);assert.equal(c.phase,'safety');assert.equal(c.permission,false);
    assert.match(reply,/contained.*yes or no/i);
    speak(c,'Yes');assert.equal(c.phase,'permission');assert.equal(c.permission,false);
    const unconfirmed=at(1);speak(unconfirmed,line);speak(unconfirmed,'There are drops');
    assert.equal(unconfirmed.status,'escalated');
  }
  for(const line of ['It’s only dripping slowly but touching a socket','There are sparks','The leak is out of control','No','Not sure']){
    const c=at(1);await propose(c,line,'CONTAINED');
    if(line==='Not sure'){
      assert.equal(c.clarification,'safety');assert.equal(c.permission,false);
      await propose(c,line,'CONTAINED');
    }
    assert.equal(c.status,'escalated',line);assert.equal(c.permission,false);
  }
});
test('intake requires the caller’s current repair, not a neighbour or resolved history',async()=>{
  for(const line of ["My neighbour's kitchen sink is leaking","The kitchen sink was leaking but it's fine now",
    'Our neighbor has a leaking kitchen tap','The kitchen sink used to leak','The kitchen sink leaked yesterday and is dry now',
    'A kitchen sink leaks next door','Someone else’s kitchen sink is dripping']){
    const c=at(0); await propose(c,line,'ISSUE');
    assert.equal(c.phase,'intake',line);assert.equal(c.status,'active');assert.equal(c.issue,null);
  }
});
test('ordinary replies work without a provider, with separate price and decision readbacks',()=>{
  const missed:string[]=[];
  for(const [i,text,phase] of [[2,'Sure thing','quote'],[2,'Okay, share it','quote'],[5,'Yes sir','decision'],
    [5,"Yep, that's it",'decision'],[6,'Approved','confirm'],[6,'I approve this','confirm'],[6,'Rejected','confirm'],
    [7,'Yes, do it','availability'],[8,'Afternoon works better','slot'],[9,"That's fine, book it",'report'],
    [10,'The sink is fixed','verify']] as const){
    const c=at(i);speak(c,text);if(c.phase!==phase||c.status!=='active')missed.push(text);
    if(i===6)assert.equal(c.quote.status,'pending');
  }
  for(const [text,amount] of [["Let's say 180 dollars",180],["I'm quoting 180 dollars",180],["My mistake, it's 320 dollars",320],
    ['For parts and labor, the total comes to $230',230],['That works out to 255 dollars',255],['We are quoting you 180 dollars for the job',180]] as const){
    const s=initial('synthetic');turn(s,text);
    if(s.amountCents!==amount*100||s.status!=='confirming') missed.push(text);
  }
  assert.deepEqual(missed,[]);
});
test('proposals can advance paraphrases only after a separate, specific yes, one phase only',async()=>{
  for(const [step,line,action,phase] of [[2,'You have my blessing to pass those details along','CONSENT','quote'],
    [8,'Put me down for the earlier window','MORNING','slot'],[8,'I would prefer the later of those two windows','AFTERNOON','slot'],
    [9,'Count me in for that appointment','BOOK','report'],[10,'I wrapped up the plumbing job','FINISHED','verify']] as const){
    const baseline=at(step),c=at(step);speak(baseline,line);assert.notEqual(baseline.phase,phase,line);
    const before=c.phase;
    assert.match(await propose(c,line,action),/yes or no/i,line);
    assert.equal(c.phase,before,line);assert.equal(c.readback?.kind,action,line);
    speak(c,'Yes');assert.equal(c.phase,phase,line);assert.equal(c.status,'active');assert.equal(c.tenantConfirmed,false);
    if(step===8) assert.match(c.proposedSlot!,action==='MORNING'?/9 to 11/:/2 to 4/);
    const cut=at(step);interruptCase(cut);await propose(cut,line,action);assert.notEqual(cut.phase,phase);
  }
});
test('no proposed action may hide a condition, refusal, danger, extra cost, other slot or question',async()=>{
  for(const [step,action,base] of [[2,'CONSENT','You have my blessing to share'],[8,'MORNING','I prefer the early window'],
    [9,'BOOK','Count me in'],[10,'FINISHED','I wrapped up the job']] as const){
    for(const line of ['Do not '+base,base+' unless it rains',base+' for 50 bucks',base+' if you can',base+'?',
      base+' but there are sparks',base+' for two hundred',base+' pending approval','Maybe '+base,base+' provided you call',
      base+' only after lunch','Can you confirm '+base,base+' and also let them enter',base+' except the last part']){
      const c=at(step);const before=c.phase;await propose(c,line,action,base);assert.equal(c.phase,before,line);
      assert.equal(c.tenantConfirmed,false);if(step===2) assert.equal(c.permission,false);
    }
  }
  for(const [step,action,line] of [[2,'CONSENT','The weather is nice'],[8,'MORNING','The later window would suit me'],
    [8,'AFTERNOON','Tomorrow morning or afternoon'],[9,'BOOK','Book the afternoon instead'],
    [10,'FINISHED','The job is almost done'],[11,'RESOLVED','Looks okay I guess'],[6,'APPROVE','Do it'],
    [7,'CONFIRM_DECISION','I guess so']] as const){
    const c=at(step);const role=c.role;await propose(c,line,action);assert.equal(c.role,role,line);assert.equal(c.tenantConfirmed,false);
    if(step===6||step===7) assert.equal(c.decision,null);
  }
});
test('provider outages retain deterministic intake and exact price validation, invalid responses cannot set money',async t=>{
  for(const provider of [async()=>null,async()=>undefined,async()=>{throw new Error('unavailable');}] as Proposer[]){
    const db=new Store(); t.after(()=>db.close()); const svc=new Service(db,undefined,undefined,provider);
    const r=db.repairs;let c=(await r.action('tester',{action:'start'})).cases[0]!;
    for(const text of steps.slice(0,6)) c=(await r.action('tester',{id:c.id,revision:c.revision,action:'turn',text})).cases[0]!;
    assert.equal(c.state.phase,'decision'); assert.equal(c.state.quote.amountCents,28000);
    const id=db.create();assert.equal((await svc.speech(id,'initial','$180')).state.status,'confirming');
    assert.equal((await svc.speech(id,'confirm','Yes')).state.status,'pending');
    assert.equal((await svc.speech(id,'replace','Actually $210')).state.status,'confirming');
    assert.equal((await svc.speech(id,'tax','$210 plus tax')).state.amountCents,null);
  }
  t.mock.method(console,'warn',()=>{});
  const db=new Store();t.after(()=>db.close());
  for(const value of [{action:'QUOTE',priceText:'$100',evidence:'$180',uncertain:false},{action:'QUOTE',evidence:'$180',priceText:'$180',uncertain:true},42]){
    const svc=new Service(db,undefined,undefined,async()=>value);
    // Even a bad proposal cannot change the caller's exact, fully parsed price.
    const {state}=await svc.speech(db.create(),'a','$180');
    assert.equal(state.amountCents,18000);assert.equal(state.status,'confirming');
    assert.throws(()=>svc.decision(state.id,'premature',state.version,'approve'));
    assert.equal((await svc.speech(db.create(),'b','about $180')).state.amountCents,null);
  }
});
test('unsafe prices and cross-role commands never become consent or a final decision',()=>{
  for(const line of ['Let’s say about 180 dollars','I am quoting $180 plus materials','My mistake, it is 180 per hour',
    'Yes, it is 180 or 200','one eighty','my quote is 180 excluding tax']) assert.equal(parse(line).amount,null,line);
  for(const text of ['Approved if it is $200','Sounds good but do not approve','Yes, do it for $180','Do it if they come today']){
    const c=at(7);speak(c,text);speak(c,'Yes');assert.equal(c.quote.status,'pending',text);
  }
});

test('validation evaluates the full reply even when a proposed action contains only an affirmative excerpt',async()=>{
  const probes:[number,string,string][]=[
    [2,'CONSENT','Yes, you can share if my landlord agrees'],[2,'CONSENT','Do I have to give you permission'],
    [2,'CONSENT','Sure, share my bank details'],[2,'CONSENT','You can give the plumber my private phone number'],
    [2,'CONSENT','Okay to share the details subject to a free visit'],[2,'CONSENT','Yes tell the plumber for seventy dollars'],
    [2,'CONSENT','I have not given permission to share'],[2,'CONSENT','Can they share my information'],
    [8,'AFTERNOON','The second slot could work depending on my shift'],[8,'MORNING','Could the morning work'],
    [8,'MORNING','Is the early slot open'],[8,'AFTERNOON','I need a later appointment next month'],
    [9,'BOOK','Great if the time changes'],[9,'BOOK','Perfect on condition that the owner pays'],
    [9,'BOOK','Is that time fine'],[9,'BOOK','Sounds great at noon'],[9,'BOOK','Great idea to come in the evening'],
    [10,'FINISHED','Have we finished the job'],[10,'FINISHED','I should have the job done soon'],
    [10,'FINISHED','The work is complete apart from the tap'],[10,'FINISHED','I have barely started getting it done']
  ];
  const wrong:string[]=[];
  for(const [n,action,line] of probes){
    const c=at(n),phase=c.phase;
    await propose(c,line,action,line.split(' ')[0]!);
    if(c.phase!==phase) wrong.push(line);
  }
  assert.deepEqual(wrong,[]);
});
test('the last retry can still use a safe model suggestion and no suggestion can skip strict stages',async()=>{
  const c=at(9);speak(c,'Hmm');speak(c,'Let me check');
  assert.match(await propose(c,'Pencil me in for that visit','BOOK'),/yes or no/i);
  assert.equal(c.phase,'slot');assert.equal(c.bookedSlot,null);
  speak(c,'Yes');
  assert.equal(c.phase,'report');
  for(const [i,action,line] of [[6,'APPROVE','That might work'],[7,'CONFIRM_DECISION','Probably'],
    [11,'RESOLVED','I hope that fixed it'],[5,'CONFIRM_PRICE','Maybe it is right']] as const){
    const r=at(i),role=r.role;await propose(r,line,action);assert.equal(r.role,role);
    assert.equal(r.tenantConfirmed,false);if(i<8) assert.notEqual(r.quote.status,'approved');
  }
});
test('readback and verification handle polite replies and ask a focused follow-up without inventing consent',()=>{
  const s=initial('test');turn(s,'$180');turn(s,'Hmm');
  assert.equal(s.status,'confirming');assert.match(s.events.at(-1)!.text,/\$180.*yes or no/i);
  turn(s,'Yes sir');assert.equal(s.status,'pending');
  const c=at(7); const reply=speak(c,'Pardon me');
  assert.match(reply,/\$280.*yes or no/i);
  assert.equal(c.quote.status,'pending');speak(c,'Yes');assert.equal(c.quote.status,'approved');
  for(const line of ['No, more leaking','No, more dripping','Well, no, leaking','No... leaking','No, it is dripping']){
    const c=at(11);speak(c,line);assert.equal(c.tenantConfirmed,false,line);
  }
  const verify=at(11);speak(verify,'No leaking');interruptCase(verify);speak(verify,'Yes');
  assert.equal(verify.tenantConfirmed,false);
});
test('general price, role and time grammar accepts complete clauses and rejects guesses',()=>{
  const wrong:string[]=[];
  for(const line of ['For the whole job it is 310 bucks','That is going to cost 310 dollars including labor and materials',
    'I can fix the sink for $310','I’d quote you $310 total','It’ll run you $310','Sorry, let me change that to 310',
    'The revised amount is $310','You’re looking at 310 dollars all in','310 dollars for both parts and labor']){
    const s=initial('quote');turn(s,'$150');turn(s,line);
    if(s.amountCents!==31000||s.status!=='confirming')wrong.push(line);
  }
  for(const line of ['Around 310 all in','It’ll run you $310 or more','I can fix it for 310 plus materials','Maybe $310','You’re looking at roughly $310']) assert.equal(parse(line).amount,null,line);
  for(const [step,text,phase] of [[6,'I approve that amount','confirm'],[6,'Please decline this estimate','confirm'],
    [7,'Yes, that is my decision','availability'],[8,'The morning one is better for me','slot'],
    [8,'I can make the afternoon window','slot'],[9,'That suits me perfectly','report'],
    [10,'The repairs are finished','verify'],[11,'There is no more leaking','complete']] as const){
    const c=at(step);speak(c,text);
    if((c.status==='complete'?c.status:c.phase)!==phase) wrong.push(text);
  }
  assert.deepEqual(wrong,[]);
});

test('permission scope is limited even when a proposal picks an affirmative fragment',async()=>{
  for(const line of ['The plumber wants permission','I have a question about permission',
    'The plumber said yes','I can share it myself','Permission is required','Yes, send my details to the neighbours',
    'Please share my information with a stranger','Okay share their contact details','Share the details with my insurer',
    'Plumber said it is fine','Sure, give him my credit card info']){
    const c=at(2);await propose(c,line,'CONSENT');
    assert.equal(c.permission,false,line);
  }
});
test('no uncertainty or consent can be inferred from a quoted instruction or a conflicting booking',async()=>{
  for(const [stage,line,action] of [[8,'Both the earlier and later slots','MORNING'],[8,'He might take the first visit','MORNING'],
    [9,'The afternoon is perfect for me','BOOK'],[9,'Sure, come by in the evening','BOOK'],[9,'They said yes','BOOK'],
    [10,'They want the leak fixed','FINISHED'],[10,'Get this job done','FINISHED']] as const){
    const c=at(stage);const phase=c.phase;
    await propose(c,line,action);assert.equal(c.phase,phase,line);
  }
});

test('scope and politeness can move without altering the complete amount or the type of decision',()=>{
  const missed:string[]=[];
  for(const text of ['With parts and labour my price is $490','For this job I’m charging $490',
    'That should come to $490','The correct amount is 490','Let me correct myself, it’s 490 dollars',
    'I can do the work for $490 in total','The total including labor and parts is 490 dollars']){
    const s=initial('case');turn(s,text);if(s.amountCents!==49000||s.status!=='confirming') missed.push(text);
  }
  for(const [step,text,expected] of [[0,'Water directly below the kitchen sink','safety'],[1,'I have the drip contained in a bucket','permission'],
    [2,'Please pass the repair details along to the plumber','quote'],[2,'Tell the plumber about it','quote'],
    [5,'Yes that is the right price','decision'],[6,'You may approve the quote','confirm'],[6,'I am declining that quote','confirm'],
    [7,'Yes, please proceed','availability'],[7,'I confirm my decision','availability'],[8,'The later slot, please','slot'],
    [9,'Yes I can make that time','report'],[10,'The kitchen faucet is now repaired','verify'],[11,'The drip is gone now','complete'],
    [11,'It isn’t leaking any longer','complete'],[11,'No more dripping at all','complete']] as const){
    const c=at(step);speak(c,text);
    if((c.status==='active'?c.phase:c.status)!==expected)missed.push(text);
  }
  assert.deepEqual(missed,[]);
});
test('scope shortcuts cannot erase qualifiers or substitute an owner choice',()=>{
  for(const line of ['With parts only it is $490','For the job excluding parts I am charging 490',
    'For materials it should come to $490','That should come to 490 if I can reuse parts','490 plus travel']){
    assert.equal(parse(line).amount,null,line);
  }
  for(const line of ['You may not approve this','You can approve it at $180','I am declining if it costs extra','I can approve only the original quote']){
    const c=at(6);speak(c,line);assert.equal(c.decision,null,line);
  }
  for(const line of ['The leak is gone for now','It seemed to have stopped','There’s no water because it is off','No, more dripping now','It is mostly fixed']){
    const c=at(11);speak(c,line);assert.equal(c.tenantConfirmed,false,line);
  }
});

test('a statement about the price alone never confirms an owner decision, and a decision cannot confirm a price',()=>{
  for(const line of ['I confirm that amount','Yes that is the price','The total is correct']){
    const c=at(7);speak(c,line);assert.equal(c.quote.status,'pending',line);
  }
  for(const line of ['I confirm my decision','I confirm that choice','Yes, that is my decision']){
    const c=at(5);speak(c,line);assert.notEqual(c.quote.status,'pending',line);
  }
});
test('a later interrupted exchange invalidates a targeted yes/no follow-up',()=>{
  const c=at(11);
  speak(c,'No dripping');speak(c,'Who is this');speak(c,'Yes');
  assert.equal(c.tenantConfirmed,false);
  const other=at(1);
  speak(other,'A few drops on the rag');interruptCase(other);speak(other,'Yes');
  assert.equal(other.permission,false);assert.notEqual(other.phase,'permission');
});

test('a cloned guided turn consumes the previous yes/no question even when it only gives help',async()=>{
  for(const [i,line,action] of [[11,'no leaking','RESOLVED'],[1,'Just a few drops on a towel','CONTAINED']] as const){
    const c=at(i);
    await propose(c,line,'UNKNOWN');
    assert.equal(c.clarification,c.phase);
    await propose(c,'Who is this','HELP');
    await propose(c,'Yes',action);
    assert.equal(c.tenantConfirmed,false,'a response to help must never close a repair');
    assert.notEqual(c.phase,'permission','a response to help is not proof of containment');
  }
});

test('grammar handles subject-first descriptions, qualified windows and finished-work reports',()=>{
  const misses:string[]=[];
  for(const [i,line,expected] of [
    [0,'My kitchen tap has water below it','safety'],[0,'The kitchen sink has water beneath it','safety'],
    [1,'It is just a tiny drip and nothing else','permission'],
    [2,'Fine by me, ask for the quote','quote'],[2,'I’m happy for you to tell the plumber','quote'],
    [2,'That is all right with me','quote'],[8,'I would take the first appointment','AM'],
    [8,"I'm available for the second appointment",'PM'],[8,'The later slot is ideal for me','PM'],
    [9,'That slot sounds great to me','report'],[9,'I will be available then','report'],[9,'Please pencil me in','report'],
    [10,'I have taken care of the kitchen sink','verify'],[10,'The leak is all sorted','verify']
  ] as const){
    const c=at(i);speak(c,line);
    if((i===8?c.proposedSlot?.endsWith(expected==='AM'?'9 to 11 AM Central time':'2 to 4 PM Central time'):c.phase===expected)!==true)misses.push(line);
    assert.equal(c.tenantConfirmed,false);
  }
  assert.deepEqual(misses,[]);
});
test('readbacks and decisions accept whole affirmative clauses, never contingencies or switches',()=>{
  const misses:string[]=[];
  for(const [i,line,expected] of [
    [3,'The quote will add up to $245','confirming'],[3,'My charge would come to $245','confirming'],
    [5,'Absolutely, that’s correct','pending'],[6,'That’s approved','approve'],[6,'No, I decline it','decline'],
    [7,'Yes, please go ahead with it','approved'],[7,'I do confirm','approved'],[7,'Go ahead, yes','approved']
  ] as const){
    const c=at(i);speak(c,line);
    if((i===6?c.decision:c.quote.status)!==expected||i===3&&c.quote.amountCents!==24500)misses.push(line);
    if(i===6)assert.equal(c.quote.status,'pending');
  }
  assert.deepEqual(misses,[]);
});
test('expanded clause grammar retains scope, timing and dollar limits',async()=>{
  for(const [i,line,action] of [
    [0,'The kitchen sink used to have water underneath it','ISSUE'],[1,'Just a drip but the floor is wet near a socket','CONTAINED'],
    [2,'Fine by me if you hide my address','CONSENT'],[3,'My price will come to roughly $245','QUOTE'],
    [5,'Absolutely, that is correct except tax','CONFIRM_PRICE'],[6,'No, I approve it','APPROVE'],
    [7,'Go ahead if it costs less, yes','CONFIRM_DECISION'],[7,'I do confirm the price','CONFIRM_DECISION'],
    [8,'We need a later appointment after lunch','AFTERNOON'],[9,'I will be available then unless work changes','BOOK'],
    [10,'I will have taken care of it by tomorrow','FINISHED'],[11,'The area is dry for now','RESOLVED']
  ] as const){
    const c=at(i),phase=c.phase;
    await propose(c,line,action);
    assert.equal(c.tenantConfirmed,false,line);
    if(i===7)assert.equal(c.quote.status,'pending',line);
    else assert.equal(c.phase,phase,line);
    if(i===3)assert.equal(c.quote.amountCents,null,line);
  }
});
