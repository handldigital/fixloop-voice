import assert from 'node:assert/strict';
import {test} from 'node:test';
import {writeFileSync} from 'node:fs';
import {initial, price, turn} from '../src/domain.js';
import {speak, startCase, type Case} from '../src/coordinator.js';

// Every row is a fresh conversation through the real rules, with no model hints.
const setup=['My kitchen sink is leaking','Contained drip','Yes, request a quote',
  '$180','Actually make that $280','Yes, I confirm $280','Approve','Yes, confirm',
  'Tomorrow morning','Yes, book it','Repair completed'];
const steps={intake:0,safety:1,permission:2,quote:4,readback:5,decision:6,confirm:7,
  availability:8,slot:9,report:10,verify:11};
type Step=keyof typeof steps|'pending';
const rows:{step:Step;input:string;expected:string}[]=[];
function group(step:Step,expected:string,inputs:string[]){
  for(const input of inputs) rows.push({step,input,expected});
}
group('intake','safety',['My kitchen sink drips','The kitchen faucet is leaking in unit 4B','Leaky kitchen tap']);
group('intake','intake',['My bathroom faucet leaks','My kitchen sink is not leaking','Kitchen sink leak in unit 5A']);
group('safety','permission',['Yes, it is just a small drip','small drip',"It's dripping into a bucket",
  'Only a slow drip','It is dripping in the bucket','It’s a minor drip','A small contained leak',
  'Just a small drip, no immediate danger','Yes, the leak is contained','Drip into a bucket']);
group('safety','safety',['Yes','Yep','Yeah','Not sure','I think it is contained']);
group('safety','Possible hazard',['Water is near an outlet','Small drip near a power socket',
  'Mostly contained but water is rising','A bucket is overflowing','The drip is not contained','No','The leak is getting worse']);
group('permission','quote permitted',['Sure','Okay','Yeah',"Yes, that's fine",'No problem, go ahead',
  'Yes please','Yup','Yes, please go ahead','Yes please request a quote','I consent','That’s fine',
  'Yes, you may','Of course','Go ahead please','Yes, no problem','OK']);
group('permission','permission',['Yes if it is free','Maybe','Can they enter?','Sure, only if free',
  'Okay if he calls first','Go ahead and authorize payment','Yes?','Yes but only tomorrow']);
group('permission','Quote request declined by tenant',['No','No thanks','No problem, but do not share my details','Yes, actually no']);
group('permission','Caller stopped the workflow',['Cancel','Do not call me again','I revoke consent']);
group('quote','read back $280',['Sorry, actually make that two hundred and eighty dollars','No, actually make that $280',
  'Actually, no, make it $280','Sorry, no, make it $280','Actually, sorry, I meant two hundred eighty',
  'Wait, actually make that $280','The corrected total is $280','No, sorry, make it two hundred and eighty bucks',
  '$180, actually $280','Two hundred eighty dollars with parts and labor included','I can do it for $280']);
group('quote','read back $180',['A hundred and eighty dollars','a hundred eighty bucks','It’s a hundred and eighty dollars']);
group('quote','read back $180.05',['A hundred and eighty dollars and five cents']);
group('quote','collecting',['About $280','$180 or $280','Two eighty','$280 plus tax','$180 today, $280 later',
  '$280?','Not $280','-280','Two hundred dollars per hour','The price is $0','$10000','$280 for parts only',
  'Sorry actually $180 to $280','No, not $280']);
group('readback','owner review $280',['Yes','Yep','That is right','Yes, I confirm $280','Correct','Yes that’s correct']);
group('readback','read back $280',['Yes, I confirm $180','Please repeat the quote']);
group('readback','collecting',['No','Yes if you include parts','I think so','It might be $300']);
group('pending','identity, pending $280',['Are you a real person?','Are you human?','Are you a bot?','Am I speaking to a human?',
  'Are you an automated assistant?','Are you a real human?','Are you AI?']);
group('pending','handoff, cleared',['Please get me a real person','I want a human','Can I speak to a representative?',
  'Are you a real person? Transfer me to a human.']);
group('decision','confirm approve $280',["It's urgent, approve it",'It is urgent, approve the quote','Please approve it',
  'Approve $280','I approve the quote for $280','Approve','Yes, approve it']);
group('decision','confirm decline $280',['Decline it','I reject the quote','Please decline','Reject $280']);
group('decision','decision',['Yes','Yup','Approve $180','Approve if it includes parts','Approve and pay him',
  'Approve it?','Approve $280 plus tax','Approve it, actually no','Maybe approve','Approve or decline']);
group('decision','Possible hazard',['It’s urgent, approve it, there’s a fire','Water near the outlet, approve it','Urgent gas leak']);
group('confirm','approved $280',["Yes, that's right",'Yup','Yes please go ahead','Yeah, that’s correct',
  'Yes, I confirm','Yes please','That is right','Confirmed','Yes, that is correct','Yes, go ahead']);
group('confirm','decision',['No','Yes but only for $180','Yes, if they can come now','Actually wait','Maybe','Yes?']);
group('confirm','Human assistance requested',['I need a real person','Please get a human','Let me talk to a manager']);
group('availability','offer PM',["I can't do the morning but afternoon works",'I cannot do tomorrow morning but I can do the afternoon',
  'Morning does not work but afternoon is fine','Tomorrow afternoon','I can come by 2-4 tomorrow','Afternoon works for me']);
group('availability','offer AM',['I can’t do the afternoon but morning works','Morning','Tomorrow morning is fine','9 am to 11 am']);
group('availability','availability',['Morning or afternoon','Morning only after 11','Afternoon maybe','Either is fine']);
group('availability','No plumber window available',['Neither window works','I cannot do morning or afternoon','No thanks']);
group('slot','booked AM',['Yes, no problem','Sure','Sounds good','That works','Yes, book it','Please book that slot',
  'Okay','Yup','Yes that’s fine','Yes, morning works','No problem, go ahead']);
group('slot','slot',['Sure if I am home','Yes, if you call first','I think so','Maybe','Is that tomorrow?']);
group('slot','Tenant declined the proposed time',['No','No thanks','Yes, but I cannot make it','No problem but not tomorrow']);
group('slot','Tenant requested another window',['Tomorrow afternoon works']);
group('report','tenant verification',["Yes, it's all done",'All fixed','Yes, all fixed','It is all done','The job is done',
  'Repair completed','I fixed the leak','All done','Yes, everything is fixed']);
group('report','report',['Yes','Maybe','I think it is done','Almost done']);
group('report','Repair not completed',['Still pending','It is not fixed','Not yet','I need more parts']);
group('report','Price or scope needs new review',['All fixed for $390','The repair is complete for an extra fee']);
group('verify','resolved',["It isn't leaking anymore","No, it's not leaking anymore",'The leak is fixed, no more water on the floor',
  'No more leaks','The leak has stopped','It’s no longer dripping','The kitchen sink is fixed',
  'No, it is not leaking any more','The sink isn’t leaking anymore','It stopped','The drip has stopped',
  'No, it’s no longer leaking','It is not dripping anymore','It doesn’t leak anymore','The leak is fixed']);
group('verify','Tenant reports unresolved repair',['It is still leaking','It is fixed but leaking again',
  'Yes, but there is a small drip','It is not fixed','The leak is fixed but it is still dripping','It’s leaking again','No']);
group('verify','verify',['Yes','Sure','Probably fixed','I think so','Is it fixed?']);
group('verify','Possible hazard',['Water is near an outlet','No more leaks but there is smoke','The leak is fixed, water on the floor',
  'The leak is fixed, no more water on the floor but the outlet is sparking']);

function describe(c:Case){
  if(c.status!=='active'){
    if(c.outcome==='resolved') assert.ok(c.tenantConfirmed&&c.workReported&&c.status==='complete');
    return c.outcome??c.status;
  }
  const total=price(c.quote.amountCents??0);
  switch(c.phase){
    case 'quote': return c.quote.amountCents ? 'read back '+total : c.quote.version ? 'collecting' : c.permission?'quote permitted':'missing permission';
    case 'decision': return c.quote.status==='pending'&&c.quote.version===2 ? 'owner review '+total : 'invalid review';
    case 'confirm': return 'confirm '+c.decision+' '+price(c.decisionCents??0);
    case 'availability':
      assert.ok(c.quote.status==='approved'&&c.decisionCents===c.quote.amountCents&&c.decisionVersion===c.quote.version);
      return 'approved '+total;
    case 'slot':
      assert.ok(c.proposedSlot&&!c.bookedSlot);
      return 'offer '+(c.proposedSlot.includes('9 to 11 AM')?'AM':c.proposedSlot.includes('2 to 4 PM')?'PM':'invalid');
    case 'report':
      assert.ok(c.bookedSlot&&c.bookedSlot===c.proposedSlot);
      return 'booked '+(c.bookedSlot.includes('9 to 11 AM')?'AM':c.bookedSlot.includes('2 to 4 PM')?'PM':'invalid');
    case 'verify': return c.workReported?'tenant verification':'missing report';
    default: return c.phase;
  }
}
function actual(step:Step,input:string){
  if(step==='pending'){
    const q=initial('synthetic');
    for(const text of ['$180','Actually $280','yes',input]) turn(q,text);
    const reply=q.events.at(-1)!.text;
    if(/automated assistant/i.test(reply)&&q.status==='pending'&&q.version===2&&q.amountCents===28000) return 'identity, pending $280';
    if(/property manager/.test(reply)&&q.status==='collecting'&&q.amountCents===null) return 'handoff, cleared';
    return q.status;
  }
  const c=startCase();
  for(const text of setup.slice(0,steps[step])) speak(c,text);
  assert.equal(c.phase,step==='readback'?'quote':step);
  speak(c,input);
  if(c.status==='active'&&c.phase==='decision'&&step!=='readback'){
    assert.equal(c.decision,null);
    assert.equal(c.quote.status,'pending');
    assert.equal(c.quote.amountCents,28000);
    return 'decision';
  }
  if(c.status==='active'&&c.phase===step&&step!=='quote'){
    if(step==='permission') assert.equal(c.permission,false);
    if(step==='slot') assert.equal(c.bookedSlot,null);
    if(step==='verify') assert.equal(c.tenantConfirmed,false);
    return step;
  }
  return describe(c);
}

test('phase-specific natural answers and unsafe counterexamples',()=>{
  const results=rows.map(row=>({...row,actual:actual(row.step,row.input)}));
  const failed=results.filter(r=>r.actual!==r.expected);
  const file=process.env.FIXLOOP_PHRASE_REPORT;
  if(file) writeFileSync(file,[
    '# FixLoop Voice · synthetic phrase replay','',
    (rows.length-failed.length)+' of '+rows.length+' passed. Each row starts from a fresh conversation. Amounts are in USD. The initial quote is $180 and the correction is $280. The offered visit is in the morning. No model is involved.','',
    '| # | Stage | Spoken phrase | Expected | Actual | Result |','|---:|---|---|---|---|---|',
    ...results.map(({step,input,expected,actual},i)=>'| '+[i+1,step,input,expected,actual,expected===actual?'PASS':'FAIL'].join(' | ')+' |'),''
  ].join('\n'));
  assert.ok(new Set(rows.map(r=>r.input)).size>=100);
  assert.deepEqual(failed,[]);
});
