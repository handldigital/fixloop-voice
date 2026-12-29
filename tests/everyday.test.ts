import {test} from 'node:test';
import assert from 'node:assert/strict';
import {speak, startCase, interruptCase} from '../src/coordinator.js';
import {parse, initial, turn, decide} from '../src/domain.js';

const journey=['The kitchen sink leaks','Contained drip','Yes, request a quote','$180','Actually $280','Yes',
  'Approve','Yes','Morning','Yes, book it','Repair completed'];
function at(n:number){
  const c=startCase();
  for(const line of journey.slice(0,n)) speak(c,line);
  return c;
}
test('permission idioms never turn yep into a refusal',()=>{
  for(const line of ['Yep, no problem','Yeah, no problem at all','Sure, no problem','Absolutely','Yes please do',
    'Sure, that is fine with me','Yes, you can ask the plumber for a quote','Of course, go ahead']){
    const c=at(2);
    speak(c,line);
    assert.equal(c.permission,true,line);
    assert.equal(c.phase,'quote');
  }
});
test('contained drips and explicit absence of danger stay in the safety workflow',()=>{
  for(const line of ['Yeah it is just a little drip','It is a small drip and nobody is in danger',
    "Yes, it's only a tiny drip, no one is in immediate danger",'Just a slow drip into the bucket']){
    const c=at(1);
    speak(c,line);
    assert.equal(c.phase,'permission',line);
    assert.equal(c.permission,false);
  }
  for(const line of ['It is a small drip and somebody is in danger','Nobody is in danger but the outlet is wet',
    'It is a little drip and nobody is in danger yet, but there are sparks','It is only a small drip but not contained']){
    const c=at(1); speak(c,line); assert.equal(c.outcome,'Possible hazard',line);
  }
});
test('verification separates absence of a leak from a partial or temporary repair',()=>{
  for(const line of ['Yes, no leak now','Yes, all fixed','No leaks anymore','No more dripping now','The sink is all fixed now']){
    const c=at(11); speak(c,line);
    assert.equal(c.outcome,'resolved',line);
    assert.equal(c.tenantConfirmed,true);
  }
  for(const line of ['Yes, no leak now but the floor is wet','All fixed except a little drip','It was fixed but it is back',
    'No leak now?','No leak now but it still drips','No more dripping near the power outlet']){
    const c=at(11); speak(c,line);
    assert.equal(c.tenantConfirmed,false,line);
  }
});
test('water below the kitchen sink starts screening and never grants consent',()=>{
  for(const line of ['There is water under my kitchen sink','Water beneath the kitchen sink','There’s water underneath our kitchen sink']){
    const c=at(0); speak(c,line);
    assert.equal(c.phase,'safety',line);
    assert.equal(c.permission,false);
  }
  for(const line of ['There is no water under my kitchen sink','Water under my bathroom sink','Water under my kitchen sink in Unit 6F']){
    const c=at(0); speak(c,line); assert.equal(c.issue,null,line);
  }
});
test('firm totals survive fillers, full scope and natural correction cues',()=>{
  const prices:[number,string[]][]=[
    [180,['So the total is 180 dollars','Um, 180 dollars','Okay, 180 dollars','That will be one hundred and eighty dollars',
      'I would charge 180','It will cost one hundred eighty dollars','180 for parts and labor',"It's $180, that includes parts and labor",
      '180 dollars total, parts and labor included','I said 180 not 280','Well, I would charge $180 for the whole job',
      'Uh, the final cost comes to a hundred eighty dollars including parts and labour']],
    [320,['Hold on, make it 320','Oh wait, it should be 320','Sorry, hold on, change that to $320']],
    [280,['Actually no wait, 280 not 180','I meant two hundred eighty dollars, not a hundred eighty dollars']]
  ];
  for(const [dollars,lines] of prices) for(const line of lines){
    const s=initial('quote');
    turn(s,'$150'); turn(s,'yes');
    const old=s.version;
    turn(s,line);
    assert.equal(s.amountCents,dollars*100,line);
    assert.equal(s.status,'confirming');
    assert.ok(s.events.at(-1)?.text.includes('$'+dollars));
    assert.throws(()=>decide(s,s.version,'approve'));
    turn(s,'Yes');
    assert.throws(()=>decide(s,old,'approve'));
    assert.equal(s.status,'pending');
  }
});
test('plumber confirmations require a fresh readback with no qualifications',()=>{
  for(const line of ['Yup, correct','Exactly','Sounds right','That is right, thanks','Yes, exactly','That sounds correct to me']){
    const c=at(5); interruptCase(c); speak(c,line);
    assert.equal(c.quote.status,'confirming',line);
    speak(c,line); assert.equal(c.quote.status,'pending',line);
  }
});
test('ambiguous, partial, approximate and contradictory prices cannot go to review',()=>{
  for(const line of ['about 180','180 plus tax','one eighty','Yes but only if it is 200','So about $180',
    '180 for parts','It should be 180 or 200','I said 180 not 280 plus tax','180 not 180','Not 180, 280',
    'Actually 180 not 280 not 320','Yes, 280 not 180','180 not about 200','180 not 280?',
    'That will be around a hundred dollars','One hundred and eighty per hour','Sounds right if tax is excluded',
    'I would charge 180 plus parts','It is $180, that does not include labor','180 and tax','180 without tax']){
    assert.equal(parse(line).amount,null,line);
    const c=at(5); speak(c,line); speak(c,'yes');
    assert.notEqual(c.quote.status,'pending',line);
  }
});
test('owner wording is bound to one current decision and its matching readback',()=>{
  for(const line of ['Yeah, approve that','I would like to approve it','Approve the quote please','Please go ahead and approve it',
    'No, reject it','I’d like to decline that quote']){
    const c=at(6); speak(c,line);
    const reject=/reject|decline/.test(line);
    assert.equal(c.decision,reject?'decline':'approve',line);
    assert.equal(c.quote.status,'pending');
    speak(c,reject?'Yes, reject it':'Yes, approve it');
    assert.equal(c.quote.status,reject?'declined':'approved',line);
  }
  const reverse=at(7); speak(reverse,'Yes, reject it');
  assert.equal(reverse.quote.status,'pending');
  for(const line of ['Do not approve it','No, approve that','Yes but only if it is 200','Approve 280 not 180',
    'Approve that for $180 please','I would like to approve it if it is $280','Yes, approve it unless it costs more']){
    for(const step of [6,7]){
      const c=at(step); speak(c,line); speak(c,'Yes');
      assert.equal(c.quote.status,'pending',line);
    }
  }
});
test('time ranges, booking idioms and completed work advance one role each',()=>{
  for(const line of ['Between nine and eleven','I can come between 9 and 11 AM','Tomorrow between two and four']){
    const c=at(8); speak(c,line);
    assert.equal(c.phase,'slot',line);
    assert.match(c.proposedSlot!,/two/.test(line)?/2 to 4 PM/:/9 to 11 AM/);
  }
  for(const line of ['Perfect, thank you','That works great','That time works for me','Yes, that works perfectly']){
    const c=at(9); speak(c,line); assert.equal(c.phase,'report',line);
  }
  for(const line of ['Yes, it is finished','We finished the repair','We have fixed the leak','The job is all done']){
    const c=at(10); speak(c,line); assert.equal(c.phase,'verify',line); assert.equal(c.tenantConfirmed,false);
  }
});

test('price scope cannot be tax alone or an explicitly tentative estimate',()=>{
  for(const line of ['It is 180 for tax','The estimate is $180','280 for the tax','About $180 total','180 in tax']){
    const c=at(4);speak(c,line);speak(c,'Exactly');
    assert.equal(c.quote.amountCents,null,line);
    assert.equal(c.role,'plumber',line);
  }
});
test('contractions, polite requests and complete statements work across roles',()=>{
  const steps:[number,string,string][]=[
    [1,"It's a tiny drip and it's under control",'permission'],
    [2,'Yes, you can go ahead','quote'],
    [2,'Go ahead and get me a quote please','quote'],
    [5,"Yeah, you've got it right",'decision'],
    [6,"I'd like you to approve this quote please",'confirm'],
    [7,'Yes, I confirm that','availability'],
    [8,'I’m free in the afternoon tomorrow','slot'],
    [9,'That time would work for me','report'],
    [10,'I’m done with the repair','verify'],
    [11,"Yes, the sink has stopped leaking",'resolved']
  ];
  const misses:string[]=[];
  for(const [n,text,expect] of steps){
    const c=at(n);speak(c,text);
    if((c.status==='active'?c.phase:c.outcome)!==expect) misses.push(text);
  }
  assert.deepEqual(misses,[]);
  for(const line of ["I'd do the repair for 325 dollars",'It comes to 325 dollars including both parts and labor',
    'The total for the repair will be $325','The entire job comes to $325','Let’s make it $325 instead',
    "Sorry, I'll need to change that to 325",'325 dollars for everything','325, all parts and labor included']){
    const c=at(4);speak(c,line);assert.equal(c.quote.amountCents,32500,line);
    assert.equal(c.quote.status,'confirming');
  }
});

test('additional complete totals, routing and availability statements advance without dropping qualifiers',()=>{
  const lines:[number,string,string][]=[
    [0,'Some water below my kitchen sink','safety'],
    [1,'There’s a tiny leak, fully contained','permission'],
    [1,'Yes, just a very small drip into the pan','permission'],
    [2,'You are welcome to ask the plumber for a quote','quote'],
    [5,'Yes, that’s the one','decision'],
    [7,'Absolutely, confirm it','availability'],
    [8,'The morning window works best','slot'],
    [9,'The time you offered works for me','report'],
    [10,'We have just finished up','verify'],
  ];
  const failed:string[]=[];
  for(const [step,line,phase] of lines){
    const c=at(step);speak(c,line);
    if(c.phase!==phase||c.status!=='active') failed.push(line);
  }
  for(const line of ['The job will be $260 including everything','It should actually be 260','That would actually cost $260']){
    const c=at(4);speak(c,line);if(c.quote.amountCents!==26000||c.quote.status!=='confirming')failed.push(line);
  }
  assert.deepEqual(failed,[]);
});
test('specific added language must still refuse exceptions and uncertainty',()=>{
  for(const [step,line] of [[1,'It’s a very small drip, fully contained except near the outlet'],
    [2,'You are welcome to ask if the trip is free'],[5,"Yes that’s the one, plus labor"],
    [7,'Absolutely, confirm it for 180'],[8,'The afternoon works best if I am free'],
    [9,'The time you offered works for me only if he calls first'],[10,'We just finished up except for the faucet'],
    [11,'It looks fixed but I still see a drip']] as const){
    const c=at(step);const role=c.role; speak(c,line);
    assert.equal(c.role,role,line);assert.equal(c.tenantConfirmed,false,line);
    if(step===2) assert.equal(c.permission,false);
  }
});
