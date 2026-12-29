import assert from 'node:assert/strict';
import {test} from 'node:test';
import {speak,startCase,interruptCase,type Case} from '../src/coordinator.js';
import {initial,turn} from '../src/domain.js';
import {guidedReply,suggestion,verifiedPrice} from '../src/proposals.js';
const steps=['Kitchen sink leak','Small drip','Yes','$280','Exactly','Approve','Yes','Morning','Yes','Repair complete'];
function at(i:number){
  const c=startCase();
  for(const t of steps.slice(0,i))speak(c,t);
  assert.equal(c.status,'active');
  return c;
}
async function propose(c:Case,text:string,action:string,uncertain=false){
  const p=await suggestion(async()=>({action,uncertain,evidence:text,priceText:null}),{text,phase:c.phase,role:c.role});
  return guidedReply(c,text,{isTotal:verifiedPrice(text,c.quote.amountCents,p)},undefined,p);
}
test('one interpreter disambiguates stages and preserves the chosen amount across polite word order',()=>{
  for(const [step,phrase,next] of [[2,'By all means','quote'],[3,'Call it 240 dollars flat','quote'],
    [4,"Okay, that’s correct",'decision'],[5,'You have my approval','confirm'],[5,'Turn it down','confirm'],
    [6,'Yes, confirmed','availability'],[7,'The second one','slot'],[8,'Yep, I will be there','report'],
    [9,'All wrapped up','verify'],[10,'Yes, problem solved','complete']] as const){
    const c=at(step);speak(c,phrase);
    assert.equal(c.status==='active'?c.phase:c.status,next,phrase);
    if(step===3)assert.equal(c.quote.amountCents,24000);
    if(step===5)assert.equal(c.quote.status,'pending');
    if(step===7)assert.match(c.proposedSlot!,/2 to 4 PM/);
  }
});
test('negative hazard descriptions, slow drips and puddles do not terminate intake or grant access',()=>{
  for(const phrase of ["My kitchen sink won't stop dripping",'A puddle under my leaking kitchen sink']){
    const c=at(0);speak(c,phrase);assert.equal(c.status,'active');assert.equal(c.phase,'safety');
  }
  for(const phrase of ['Small leak, no hazard','Not dangerous, just annoying',"Nobody’s in danger, only dripping"]){
    const c=at(1);speak(c,phrase);assert.equal(c.status,'active');assert.equal(c.permission,false);
    if(c.phase==='safety')assert.equal(c.clarification,'safety');
  }
  for(const phrase of ['No hazard but smoke','No danger yet, just a few sparks','The water is hot and steaming']){
    const c=at(1);speak(c,phrase);assert.equal(c.outcome,'Possible hazard');
  }
  for(const phrase of ['Sure, no worries',"I don't mind"]){
    const c=at(2);speak(c,phrase);assert.equal(c.phase,'quote');assert.equal(c.permission,true);
  }
  const c=at(2);speak(c,'Does no mean I cannot get help?');assert.equal(c.status,'active');assert.equal(c.permission,false);
});
test('an unclear acknowledgement retains a readback, never a withdrawal, changed total or qualifier',()=>{
  const s=initial('sample');turn(s,'$280');turn(s,'Yep, sounds good');
  assert.equal(s.amountCents,28000);assert.equal(s.status,'confirming');assert.match(s.events.at(-1)!.text,/280.*yes or no/i);
  turn(s,'yes');assert.equal(String(s.status),'pending');
  for(const reply of ['No','Actually','Only for labor','Maybe change it','Plus tax','Yes but $350']){
    const a=initial('sample');turn(a,'$280');turn(a,reply);turn(a,'Yes');assert.notEqual(a.status,'pending',reply);
  }
});
test('a proposed action never advances a repair on a model guess',async()=>{
  for(const [i,action,phrases] of [[9,'FINISHED',['Half done','Fixed it temporarily','All done with the inspection']],
    [7,'MORNING',["I'm busy in the morning",'The morning is booked']],
    [8,'BOOK',['That works for them','Sure I am busy','Fine I will be at work']],
    [2,'CONSENT',['Go ahead and forget it']]] as const){
    for(const phrase of phrases){
      const c=at(i),phase=c.phase;await propose(c,phrase,action);assert.equal(c.phase,phase,phrase);
    }
  }
});
test('a proposed step requires a new uninterrupted yes in the same role',async()=>{
  for(const mode of ['yes','no','cut','question']){
    const c=at(9);const reply=await propose(c,'I wrapped up the plumbing job','FINISHED');
    assert.equal(c.workReported,false);assert.match(reply,/yes or no/i);
    if(mode==='cut')interruptCase(c);
    if(mode==='question')speak(c,'Who is this');
    speak(c,mode==='no'?'no':'yes');assert.equal(c.workReported,mode==='yes');
    assert.equal(c.tenantConfirmed,false);
  }
});
test('malformed and unknown labels fall back to the complete local meaning, uncertain danger asks once',async()=>{
  for(const value of [undefined,42,{action:'UNKNOWN',uncertain:true,priceText:null,evidence:'$180'}]){
    const c=at(3);
    const p=await suggestion(async()=>value,{role:c.role,phase:c.phase,text:'$180'});
    guidedReply(c,'$180',{isTotal:verifiedPrice('$180',null,p)},undefined,p);
    assert.equal(c.quote.status,'confirming');assert.equal(c.quote.amountCents,18000);
  }
  const c=at(0);await propose(c,'My kitchen sink leaks','UNKNOWN',true);
  assert.equal(c.phase,'safety');await propose(c,'a couple of drops','HAZARD',true);
  assert.equal(c.status,'active');assert.equal(c.clarification,'safety');
  const bad=at(1);await propose(bad,'Water is near a socket','HAZARD',true);
  assert.equal(bad.outcome,'Possible hazard');
});
test('third-party residences never open a unit case',async()=>{
  for(const line of ["The sink at my sister's place in the kitchen is leaking",'My friend has a leaking kitchen sink',
    "The upstairs flat's kitchen sink is leaking","My brother's kitchen sink drips"]){
    const c=at(0);await propose(c,line,'ISSUE');assert.equal(c.phase,'intake');assert.equal(c.issue,null);
  }
});

test('safety uncertainty prompts for containment before escalation and never grants permission',()=>{
  for(const line of ['Maybe it is a small leak','I could be mistaken','Unsure about that']){
    const c=at(1);
    assert.match(speak(c,line),/contained.*yes or no/i);
    assert.equal(c.status,'active');assert.equal(c.permission,false);
    speak(c,'No');assert.equal(c.status,'escalated');assert.equal(c.permission,false);
  }
});
test('a wrong label cannot erase an exact standalone price or clear a hesitant assent',async()=>{
  const c=at(3);await propose(c,'$280','CONFIRM_PRICE');
  assert.equal(c.quote.amountCents,28000);assert.equal(c.quote.status,'confirming');
  for(const remark of ['Uh huh, okay','That sounds about right','Yeah I hear you']){
    speak(c,remark);assert.equal(c.quote.amountCents,28000);assert.equal(c.quote.status,'confirming');
  }
});
test('partial work and unavailable time cannot even solicit an affirmative model readback',async()=>{
  for(const [i,line,action] of [[9,'Half done','FINISHED'],[7,"I'm busy in the morning",'MORNING']] as const){
    const c=at(i);await propose(c,line,action);assert.equal(c.readback,undefined);
    speak(c,'Yes');assert.equal(c.phase,i===7?'availability':'report');
  }
});

test('stage grammar composes polite introductions, explicit scope, visit choices and completed work',()=>{
  for(const [i,phrase,result] of [
    [1,'Only a very small trickle into a pot','permission'],
    [2,'Yes, please go ahead and contact the plumber','quote'],
    [3,'We can take care of the kitchen sink for $245 all in','quote'],
    [4,'That is precisely right','decision'],
    [5,"I'd prefer to decline this quote",'confirm'],
    [6,'Yes, I confirm my choice','availability'],
    [7,'I could come by tomorrow in the afternoon','slot'],
    [8,'Please go ahead and schedule the visit','report'],
    [9,'We have now finished the sink repair','verify'],
    [10,'The kitchen sink has stopped dripping completely','complete']] as const){
    const c=at(i);speak(c,phrase);
    assert.equal(c.status==='active'?c.phase:c.status,result,phrase);
    if(i===3)assert.equal(c.quote.amountCents,24500);
  }
});
test('negated danger never hides a second hazard and a request for clarification never declines permission',()=>{
  for(const line of ['No fire, no sparks','No flooding or danger','It is contained and there are no sparks']){
    const c=at(1);speak(c,line);assert.equal(c.status,'active');assert.equal(c.permission,false);
  }
  for(const line of ['No, sparks','No fire, gas smell','No danger but the socket is sparking']){
    const c=at(1);speak(c,line);assert.equal(c.outcome,'Possible hazard');
  }
  for(const line of ["What if I don't share it?","You cannot contact them unless I agree?"]){
    const c=at(2);speak(c,line);assert.equal(c.status,'active');assert.equal(c.permission,false);
  }
});
