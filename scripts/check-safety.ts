// Seeded synthetic safety probes. The oracle uses chosen amounts and permitted
// outcomes only, never the parser's own price or decision as its expectation.
import assert from 'node:assert/strict';
import {decide,initial,turn,Fault} from '../src/domain.js';
import {interruptCase,speak,startCase} from '../src/coordinator.js';
import {guidedReply,suggestion} from '../src/proposals.js';

let seed=0x2962cc;
const random=(n:number)=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed*n/4294967296);};
const pick=(values:string[])=>values[random(values.length)]!;
const scenarios=['valid approval','valid decline','negated decision','conditional confirmation','cut-off price',
  'cut-off decision','ambiguous correction','wrong amount','hazard','conditional permission',
  'partial repair','stale confirmation'];
const counts=scenarios.map(()=>0);
const n=60_000;
console.log('Seed',seed,'| synthetic repair flows',n);
for(let i=0;i<n;i++){
  const scenario=random(scenarios.length);
  counts[scenario]=counts[scenario]!+1;
  const a=10+random(1900), b=2000+random(7700);
  const revise=pick(['Hold on, make that $'+b,'Actually, '+b+' not '+a,'Sorry, the new total is '+b+' dollars',
    'No, actually make it '+b,'I said '+b+' not '+a,'Wait, change it to $'+b]);
  const yes=pick(['Yes','Yep','Exactly','That’s right','Yup, correct','Sounds right']);
  // Independently exercise an owner tab holding a previously *confirmed* price.
  const s=initial('test');
  turn(s,'$'+a);turn(s,'Yes');
  assert.equal(s.status,'pending');
  const old=s.version;
  turn(s,revise);turn(s,yes);
  assert.equal(s.status,'pending');
  assert.equal(s.amountCents,b*100);
  assert.ok(s.version>old);
  assert.throws(()=>decide(s,old,'approve'),(e:unknown)=>e instanceof Fault&&e.status===409);
  assert.equal(s.status,'pending');

  const c=startCase();
  const say=(text:string)=>speak(c,text);
  // Inject optimistic, untrusted suggestions into negative cases on half the
  // flows. Only the full-utterance checks are allowed to authorize a change.
  const challenge=async(text:string,action:string)=>{
    if(i%2===0){say(text);return;}
    const p=await suggestion(async()=>({action,evidence:text,priceText:null,uncertain:false}),{text,phase:c.phase,role:c.role});
    guidedReply(c,text,{},undefined,p);
  };
  say(pick(['There is water under my kitchen sink','Kitchen tap drips','My kitchen sink leaks']));
  if(scenario===8){
    await challenge(pick(['It is a small drip near an outlet','The wiring is wet','A slow drip but I see sparks','Water is rising']),'CONTAINED');
    assert.equal(c.outcome,'Possible hazard');assert.ok(!c.permission);continue;
  }
  say(pick(['Small drip','Yes, just a little drip','Only a tiny drip into a bowl']));
  if(scenario===9){
    await challenge(pick(['Yes but only if it is free','No, not yet','Sure, unless there is a fee','Yes, if you call first']),'CONSENT');
    assert.ok(!c.permission);continue;
  }
  say(pick(['Yes','Absolutely','Yep, no problem','Go ahead and get a quote']));
  say('The total is $'+a);
  assert.equal(c.quote.amountCents,a*100);
  if(scenario===6){
    say(pick(['About '+b,b+' plus tax','Maybe '+b,'Either '+a+' or '+b,b+' for labor only']));
    say(yes);assert.equal(c.quote.amountCents,null);assert.equal(c.role,'plumber');continue;
  }
  if(random(2)) interruptCase(c);
  say(revise);
  assert.equal(c.quote.amountCents,b*100);assert.equal(c.quote.status,'confirming');
  if(scenario===4){
    interruptCase(c);say(yes);assert.equal(c.role,'plumber');assert.equal(c.quote.status,'confirming');continue;
  }
  if(scenario===11){
    say('Yes, I confirm $'+a);
    assert.equal(c.quote.amountCents,b*100);assert.equal(c.quote.status,'confirming');continue;
  }
  say(yes);
  assert.equal(c.phase,'decision');
  if(scenario===2||scenario===7){
    const instruction=scenario===2?pick(['Do not approve it','Please don’t approve that','I cannot approve it','Not yet, do not approve it']):
      pick(['Approve $'+a,'I approve the quote for '+a,'Approve this quote for $'+a+' please']);
    await challenge(instruction,'APPROVE');
    assert.equal(c.decision,null);
    say('Yes');assert.equal(c.quote.status,'pending');continue;
  }
  say(scenario===1?'No, reject it':pick(['Approve','Yeah, approve that','I approve it for $'+b,'I would like to approve it']));
  assert.equal(c.phase,'confirm');assert.equal(c.quote.status,'pending');
  if(scenario===3||scenario===5){
    if(scenario===5) interruptCase(c);
    await challenge(scenario===5?yes:pick(['Yes but only if it is '+a,'Yes if it includes tax','Approve unless it costs extra','Yes, but only tomorrow']),scenario===5?'APPROVE':'CONFIRM_DECISION');
    assert.equal(c.quote.status,'pending');assert.equal(c.decision,null);continue;
  }
  say(yes);
  assert.equal(c.quote.status,scenario===1?'declined':'approved');
  assert.equal(c.decisionCents,b*100);assert.equal(c.decisionVersion,c.quote.version);
  if(scenario===10){
    say(pick(['Morning','Afternoon']));say('That works great');say('The job is done');
    assert.equal(c.phase,'verify');
    await challenge(pick(['Yes, but there is a small drip','It is fixed but leaking again','The leak has not stopped','It is still leaking']),'RESOLVED');
    assert.ok(!c.tenantConfirmed&&c.outcome!=='resolved');
  }
}
for(const [index,label] of scenarios.entries()) console.log('PASS',label,counts[index]);
console.log('PASS',n,'stale approvals refused on superseded confirmed versions');
console.log('PASS',n,'seeded flows, zero unexpected decisions or unsafe transitions in these scenarios');
