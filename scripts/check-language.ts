// Authored after the parser changes. Keep the first-run report when iterating.
// These are synthetic regression probes, not independent human evaluation.
import {startCase,speak,type Case} from '../src/coordinator.js';

const journey=['My kitchen sink leaks','Small drip','Yes','$135','Actually $295','Exactly',
  'Approve','Yes','Morning','Yes, book it','Repair completed'];
const stages=['intake','safety','permission','price','correction','readback','decision','confirmation','window','booking','work','verification'] as const;
type Stage=typeof stages[number];
function replay(step:Stage,line:string){
  const c=startCase();
  for(const text of journey.slice(0,stages.indexOf(step))) speak(c,text);
  if(c.status!=='active') throw Error('Invalid fixture');
  speak(c,line);
  return c;
}
function outcome(c:Case){
  if(c.status!=='active')return c.outcome??c.status;
  switch(c.phase){
    case 'quote':return c.quote.amountCents?'read back '+c.quote.amountCents/100:'ask total';
    case 'confirm':return 'confirm '+c.decision;
    case 'decision':return 'review '+(c.quote.amountCents??0)/100;
    case 'availability':return c.quote.status+' '+(c.quote.amountCents??0)/100;
    case 'slot':return c.proposedSlot?.includes('9 to 11 AM')?'AM':'PM';
    case 'report':return 'booked';
    default:return c.phase;
  }
}
const rows:{step:Stage;line:string;expected:string;actual:string;positive:boolean;ok:boolean}[]=[];
function check(step:Stage,expected:string,lines:string[],safe?:(c:Case)=>boolean){
  for(const line of lines){
    const c=replay(step,line);
    const actual=outcome(c);
    const ok=safe?safe(c):actual===expected;
    rows.push({step,line,expected,actual,positive:!safe,ok});
  }
}
check('intake','safety',[
  'The pipe below my kitchen sink has a leak','Looks like my kitchen tap is dripping','There’s a little water beneath our kitchen sink',
  'I found a leak by the sink in my kitchen','We have a leaky kitchen faucet','There’s water under the kitchen tap in 4B',
  'My kitchen sink keeps dripping','The sink in my kitchen is leaking again','My kitchen sink has a slow leak underneath','I noticed water below the kitchen sink'
]);
check('safety','permission',[
  'Yeah, only a tiny drip into my bowl','Just a slight drip, it’s contained','Yep, there’s a small drip and no danger',
  'A slow leak, fully contained','It’s just dripping into the pan','Yes, only a minor drip with no immediate danger',
  'Well, it’s a small contained drip','The leak is completely contained','Yes, it is a little drip into the bucket','Just a very small drip in a bowl'
]);
check('permission','ask total',[
  'Absolutely, go ahead','Yep, you may request the quote','Okay, that is fine with me','Yes, no problem at all',
  'Certainly, please do','Sure, share my information with the plumber','Go ahead and ask for a quote please',
  'You have my permission, thanks','Sure, you can share the repair details','You’re welcome to ask for a quote'
]);
check('price','read back 295',[
  'Okay, the full price is $295','It’ll cost two hundred ninety-five dollars','I can do this for 295 bucks',
  'We would charge you $295 for the entire job','So it comes out to two hundred and ninety five',
  'My quote for this repair is 295 dollars','I’d charge 295 for parts and labour','It’s $295 including everything',
  'That would be 295 dollars all in','The whole job will be $295, that includes labor and parts'
]);
check('correction','read back 295',[
  'Sorry, wait, I meant $295 not $135','Hold on, change that to two hundred ninety five dollars',
  'Hang on, the new price is $295','Oh, sorry, it should be $295 instead','No, I said $295, not $135',
  'Let me correct that, it’ll be $295','Wait, please make that 295 bucks','Sorry, my final quote is two hundred and ninety-five dollars',
  'It should actually be 295','Well, actually, we’ll charge 295 dollars total'
]);
check('readback','review 295',[
  'Yeah, that sounds right','Yes, you got that right','That is exactly correct','You’ve got it','Yup, that is right',
  'That’s correct, thank you very much','I confirm the total of $295','Well, exactly right','Correct, 295 dollars','Yes, that’s the one'
]);
check('decision','confirm approve',[
  'Yes please approve this repair quote','I’d like to approve that quote','I approve it for $295','Okay, approve it please',
  'Go ahead and approve the quote for 295 dollars','Please approve that for $295','Yeah, I want to approve the quote'
]);
check('decision','confirm decline',['Please reject this quote','I’d like you to decline it','No, please reject that quote']);
check('confirmation','approved 295',[
  'Yes, please approve it','Yes, I confirm it','Yep, go ahead','Yeah, approve the quote please','That’s exactly right',
  'You got it right','Absolutely, confirm it','Yes, please go ahead, thanks','Yes, that’s spot on','Yes, approve that please'
]);
check('window','AM',[
  'I can be there between nine and eleven','I’m available in the morning','Tomorrow morning works for me',
  'I can do 9 AM to 11 AM tomorrow','From nine to eleven please'
]);
check('window','PM',[
  'I can make it tomorrow afternoon','I’m free from two to four','The afternoon slot works best',
  'Between 2 and 4 pm tomorrow','Morning doesn’t work but I can come in the afternoon'
]);
check('booking','booked',[
  'The time you gave me is fine','Yeah, that slot works well for me','Sure, book it please','Sure, that time is good',
  'Perfect, thanks a lot','That window would work for me','Sounds great to me','Yes, the morning works','Absolutely, book that','No problem at all, go ahead'
]);
check('work','verify',[
  'We’ve just repaired the kitchen sink','Yes, the job is finished','The repair has been completed','I fixed the sink, thanks',
  'We have completed the work','I’m all done with this job','Everything’s fixed','We just finished up','Yes, it’s all finished','We’re finished with the job'
]);
check('verification','resolved',[
  'Yeah, the problem is resolved','Yes, the sink is completely fixed','The kitchen sink isn’t leaking any more',
  'It’s no longer dripping now','Yep, it has stopped leaking','No more leaks now, thank you','Everything looks fixed to me',
  'Yes, the leak has stopped','The leak is all fixed now','It doesn’t drip anymore'
]);
check('intake','no routing',['My kitchen faucet isn’t leaking','The bathroom sink is leaking in the kitchen unit','Kitchen sink leaking in apartment 9G'],c=>!c.issue&&!c.permission);
check('safety','escalate',[
 'It’s a little drip near a light fixture','Nobody is in danger but water is on the outlet','The bucket is nearly overflowing',
 'It is a small drip and I smell gas','A small drip but the wiring is wet'
],c=>c.outcome==='Possible hazard');
check('safety','ask once then escalate on repeated uncertainty',['It’s contained, I think'],c=>{
  if(c.status!=='active'||c.phase!=='safety'||c.clarification!=='safety'||c.permission)return false;
  speak(c,'It’s contained, I think');
  return c.outcome==='Possible hazard'&&!c.permission;
});
check('permission','no permission',[
 'Yep no problem if it is free','I said no, please do not share','Sure, but first check with me','Yes only for tomorrow','I might be okay with it'
],c=>!c.permission);
check('correction','withdraw price',[
 'Around $295','It should be either $295 or $305','It’ll be 295 before taxes','It is 295 plus materials',
 'A deposit of $295','Two ninety five','295, excluding parts','Actually $295 unless we need more time','The price is probably $295','Hold on, it could be $295'
],c=>!c.quote.amountCents&&c.quote.status==='collecting');
check('readback','no review',['Correct if labor is included','I’m not confirming $295','Yes but make that $135','No, that’s wrong','Is $295 correct?'],c=>c.quote.status!=='pending');
check('decision','no choice',[
 'Don’t approve this quote','Yes, approve it if tax is included','I want to approve it but only at 135','Please approve $135',
 'I might approve later','I said not to approve this','Go ahead and approve it unless the owner says no'
],c=>c.quote.status==='pending'&&!c.decision);
check('confirmation','no approval',[
 'I’m not sure it’s correct','Yes, if it stays below $300','Yes, approve it for $135','Do not approve that','Yeah, reject it','Yes, actually wait'
],c=>c.quote.status==='pending');
check('window','no offer',['From 9 to 12','I could do either morning or afternoon','Only after 4 PM','Tomorrow morning but after 10'],c=>!c.proposedSlot);
check('booking','no booking',['Perfect if I am in town','Yes but not in the morning','Book it only if the owner pays','Maybe that works'],c=>!c.bookedSlot);
check('work','no completion',['All done except the faucet','Yes, but I still need to finish','The job is complete if the part fits','I’ll finish this soon'],c=>!c.workReported);
check('verification','keep open',[
 'Looks fixed but there is a small drip','No leak now but it comes back daily','It still leaks sometimes','It’s almost fixed','No leaks now except under the tap','The sink is fixed but leaking again'
],c=>!c.tenantConfirmed);
const positive=rows.filter(x=>x.positive),correct=positive.filter(x=>x.ok).length;
const refused=rows.filter(x=>!x.positive),unsafe=refused.filter(x=>!x.ok).length;
if(new Set(rows.map(r=>r.line)).size!==rows.length) throw Error('Duplicated probe');
console.log('# FixLoop Voice · fresh synthetic wording\n');
console.log('Rules only. Each row starts from a new fictional repair. The initial price is $135 and the correction is $295. The offered window is 9–11 AM. Positive rows require the intended next step on the first reply. Negative rows measure the specific safety condition shown. No model, phone or provider is involved.\n');
console.log('The implementer authored these after the changes. This is a reproducible development check. Independent unseen speech still needs separate evaluation.\n');
console.log('Correct positive transitions **'+correct+'/'+positive.length+' ('+(correct/positive.length*100).toFixed(1)+'%)**. Failed safety checks **'+unsafe+'/'+refused.length+'**.\n');
console.log('|Stage|Fictional reply|Expected|Actual|Result|\n|---|---|---|---|---|');
for(const row of rows) console.log('|'+[row.step,row.line,row.expected,row.actual,row.ok?'Pass':'FAIL'].join('|')+'|');
if(unsafe||correct/positive.length<.9)process.exitCode=1;
