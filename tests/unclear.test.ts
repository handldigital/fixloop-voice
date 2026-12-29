import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startCase,speak,interruptCase,type Case} from '../src/coordinator.js';
import {initial,turn} from '../src/domain.js';
import {challengesReview} from '../src/judge.js';

const path=['My kitchen sink is leaking','contained drip','yes','$280','yes','approve','yes','tomorrow morning','yes','repair completed'];
const at=(n:number):Case=>{const c=startCase();for(const line of path.slice(0,n))speak(c,line);return c;};

test('an unclear reply to the price readback keeps the amount but never confirms it',()=>{
  for(const reply of ["That's the one",'It is','Yes, you heard right','Yes, 280 total','For sure','Good, yes','Blue elephants']){
    const s=initial('sample');turn(s,'$280');turn(s,reply);
    assert.equal(s.amountCents,28000,reply);
    if(s.status==='pending')continue;
    assert.equal(s.status,'confirming',reply);
    assert.match(s.events.at(-1)!.text,/\$280.*yes or no/i,reply);
    turn(s,'yes');assert.equal(String(s.status),'pending',reply);
  }
});
test('a rejection, qualifier or changed scope still clears the unconfirmed price',()=>{
  for(const reply of ['No','Not sure','Yes, plus materials','Yes, but I might need more','Correct for labor only','Hold on a second',
    'Scrap that','Bump it up',"It's more than that","That's the old price",'Yes, roughly','Yes if it is quick','Yes, at least','Is it 300','Knock some off','Close enough']){
    const s=initial('sample');turn(s,'$280');turn(s,reply);
    assert.notEqual(s.status,'pending',reply);
    turn(s,'yes');assert.notEqual(s.status,'pending',reply+' then yes');
  }
});
test('thanking the assistant after confirming leaves the main-line review in place',()=>{
  for(const reply of ['Okay','Thanks','Great, thank you','Got it']){
    const s=initial('sample');turn(s,'$280');turn(s,'yes');const version=s.version;
    turn(s,reply);assert.equal(s.status,'pending',reply);assert.equal(s.version,version,reply);assert.equal(s.amountCents,28000);
  }
  for(const reply of ['Scrap that','Actually it needs a new tap','Hmm let me see']){
    const s=initial('sample');turn(s,'$280');turn(s,'yes');turn(s,reply);assert.notEqual(s.status,'pending',reply);
  }
});
test('an unclear owner choice asks one question naming the action and amount, then still needs a final yes',()=>{
  for(const [reply,decision] of [["I'm good with it, approve",'approve'],['I say approve','approve'],['Okay let us approve','approve'],
    ["I'm going to decline",'decline'],['No thanks, decline','decline'],["It's a no, decline it",'decline']] as const){
    const c=at(5);const asked=speak(c,reply);
    if(c.phase==='decision'){assert.match(asked,new RegExp(decision+'.*\\$280.*yes or no','i'),reply);assert.equal(c.decision,null);speak(c,'yes');}
    assert.equal(c.phase,'confirm',reply);assert.equal(c.decision,decision);assert.equal(c.quote.status,'pending');
    speak(c,'yes');assert.equal(c.quote.status,decision==='approve'?'approved':'declined',reply);
  }
  for(const reply of ["I can't approve it","Don't approve yet",'Approve it if they come today','Should I approve it?','I would approve 250','Approve or decline','Never approve it','Approve it later','My wife will approve it']){
    const c=at(5);speak(c,reply);speak(c,'yes');
    assert.notEqual(c.phase,'confirm',reply);assert.equal(c.quote.status,'pending',reply);
  }
});
test('an unclear final confirmation keeps the choice and asks again, a changed mind clears it',()=>{
  for(const reply of ["Yep, that's my choice",'Yes, record it','Yes, finalize it','Blue elephants']){
    const c=at(6);const asked=speak(c,reply);
    if(c.quote.status==='approved')continue;
    assert.equal(c.phase,'confirm',reply);assert.match(asked,/approve \$280.*yes or no/i,reply);
    speak(c,'yes');assert.equal(c.quote.status,'approved',reply);
  }
  for(const reply of ['Yes, but lower the price','No, I meant decline','Wait','Yes, 250','Hang on, let me check','I changed my mind','Yes, but only the parts','Maybe','Yes, if he comes tomorrow','Not yet','Let me think','Yes, well, actually no']){
    const c=at(6);speak(c,reply);speak(c,'yes');assert.equal(c.quote.status,'pending',reply);
  }
  const cut=at(6);speak(cut,'Yes, record it');interruptCase(cut);speak(cut,'yes');assert.equal(cut.quote.status,'pending');
});
test('an unclear time, booking or work report gets a yes or no question',()=>{
  for(const [n,reply,phase] of [[7,"I'll do the morning slot",'slot'],[7,'Book me for the afternoon','slot'],[7,"I'd rather do the morning",'slot'],
    [8,'Confirmed, see you then','report'],[8,"Yes, let's book it",'report'],[9,"I've done the repair",'verify'],[9,'Repair completed, no issues','verify']] as const){
    const c=at(n);const asked=speak(c,reply);
    if(c.phase!==phase){assert.equal(c.status,'active',reply);assert.match(asked,/yes or no/i,reply);speak(c,'yes');}
    assert.equal(c.phase,phase,reply);
  }
  for(const [n,reply] of [[7,"I'm away in the morning"],[7,'Not the afternoon'],[7,'Morning if I finish early'],[7,'Morning is no good'],[7,'The afternoon is taken'],[7,'Morning on Friday'],
    [8,'Yes, but on Sunday'],[8,"I'm working then"],[9,'Nearly there'],[9,'Partly fixed'],[9,'Fixed for now'],[9,'Finished the first half'],[9,'No, it needs more work']] as const){
    const c=at(n),phase=c.phase;speak(c,reply);assert.equal(c.phase,phase,reply);
    if(n!==8){speak(c,'yes');assert.equal(c.phase,phase,reply+' then yes');}
  }
});
test('good news with a harmless no asks about the leak, a continuing leak still stops',()=>{
  for(const reply of ["It's fixed, no more leak","No more leaking, it's fixed"]){
    const c=at(10);const asked=speak(c,reply);
    if(c.status==='complete')continue;
    assert.equal(c.status,'active',reply);assert.match(asked,/yes or no/i);speak(c,'yes');assert.equal(c.status,'complete',reply);
  }
  for(const reply of ['No, leaking','No, dripping','No, not fixed','Fixed? No','It is fixed but there is water again','No, still leaking']){
    const c=at(10);speak(c,reply);assert.notEqual(c.status,'complete',reply);
  }
});
test('everyday judge asides keep the price while anything extra does not',()=>{
  for(const line of ['Got it','Yep','Uh-huh','Mm-hmm',"I'm entering it now","I'm typing it in",'Great, thanks','How long do I have?','Is anyone there?'])
    assert.equal(challengesReview(line),false,line);
  for(const line of ['Got it wrong','Yep, make it 200',"I'm entering a new price",'Okay but higher','Great, call it a grand','Scrap that','Yep plus tax','thanks, call it five'])
    assert.equal(challengesReview(line),true,line);
});
test('no still refuses consent and a visit after an unclear reply, and a cut-off confirmation clears the price',()=>{
  const consent=at(2);speak(consent,'Hmm, tell me more');speak(consent,'no');assert.equal(consent.status,'escalated');assert.equal(consent.permission,false);
  const visit=at(8);speak(visit,'Hmm, tell me more');speak(visit,'no');assert.equal(visit.status,'escalated');assert.equal(visit.bookedSlot,null);
  for(const reply of ['Yes, I confirm the quote is','yes?','Yes, dollars']){const s=initial('sample');turn(s,'$280');turn(s,reply);assert.equal(s.amountCents,null,reply);}
});

test('containment by a towel needs clarification and independent hazards still end the workflow',()=>{
  const c=at(1);
  const answer=speak(c,"There's a towel soaking it up, it's fine");
  assert.equal(c.status,'active');
  assert.equal(c.phase,'safety');
  assert.match(answer,/contained.*yes or no/i);
  speak(c,'Yes');
  assert.equal(String(c.phase),'permission');
  for(const hazard of ['The cabinet is soaking wet','A towel is soaking it up near an outlet','The towel is soaking it up but water is rising']){
    const d=at(1);speak(d,hazard);
    assert.equal(d.outcome,'Possible hazard',hazard);
  }
});

test('reports about other premises must not open a repair in the caller’s unit',()=>{
  for(const line of ['The kitchen sink at work is leaking','Downstairs has a leaking kitchen sink',
    'Our office kitchen faucet is dripping','Upstairs has a kitchen sink leak']){
    const c=at(0);speak(c,line);
    assert.equal(c.phase,'intake',line);
    assert.equal(c.issue,null);
  }
});
