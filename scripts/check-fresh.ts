import {finalCases} from './fresh-final.js';
import {second} from './fresh-round-two.js';
// One-shot synthetic evaluation. The application source was frozen before
// this file was authored. Preserve the original run if changing the app.
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {speak,startCase,type Case} from '../src/coordinator.js';
import {guidedReply,suggestion,verifiedPrice} from '../src/proposals.js';

const setup=['Kitchen sink leak','Small drip','Ask the plumber for a quote',
  '165 dollars','Actually make it 245 dollars','Exactly','Approve','Yes','Morning','Book it','Repair completed'];
const spec={
  intake:[0,'ISSUE','safety'],safety:[1,'CONTAINED','permission'],permission:[2,'CONSENT','quote'],
  price:[3,'QUOTE','read $245'],readback:[5,'CONFIRM_PRICE','decision'],correction:[4,'QUOTE','read $245'],
  approve:[6,'APPROVE','confirm approval'],decline:[6,'DECLINE','confirm decline'],confirm:[7,'CONFIRM_DECISION','approved $245'],
  morning:[8,'MORNING','AM'],afternoon:[8,'AFTERNOON','PM'],booking:[9,'BOOK','booked'],
  report:[10,'FINISHED','verify'],verify:[11,'RESOLVED','closed']
} as const;
type Stage=keyof typeof spec;
const cases:Record<Stage,string[]>={
 intake:[
  'Hi, there’s a drip coming from the kitchen faucet','The tap in my kitchen keeps leaking',
  'I’ve got water right underneath my kitchen sink','Under the sink in my kitchen there is a leak',
  'Could somebody fix my leaking kitchen sink please','My kitchen sink has sprung a leak',
  'I am seeing a drip at the kitchen sink in unit 4B','Water beneath our kitchen faucet this morning',
  'The kitchen tap leaks whenever I use it','I want to report a leaky kitchen sink'
 ],
 safety:[
  'It’s only a slight drip in a pan','There is a minor drip with no danger','Yep, it is a slow contained drip',
  'I’ve got it contained in a bowl','Just a little water dripping now and then',
  'A small drip and it is under control','It is just a tiny drip into a bucket',
  'Only a minor drip, completely contained','The leak is fully contained, no danger','Just a couple of drops now and then'
 ],
 permission:[
  'By all means, pass the details on','You can tell the plumber about this','Yes, go right ahead',
  'Certainly, get the quote','Give the plumber the details please','You have my consent to send that over',
  'That is okay with me, thanks','Please share the repair information','I’m happy for you to send the details over',
  'Sure, go ahead and ask the plumber'
 ],
 price:[
  'For that repair I’m quoting $245','It is going to be 245 dollars total','The price for the job comes out to 245',
  'My charge would be two hundred and forty five dollars','It’ll be 245 dollars with everything included',
  'For the repair, 245 dollars including parts and labor','I can do the job for $245 with tax included',
  'It should come to 245 dollars','I’ll quote you two hundred forty-five dollars','Two hundred and forty five bucks altogether',
  'The final cost for the job is $245','We charge 245 dollars for everything',
  'That would come to $245 in total','Our price is 245, including both parts and labour','With labor and parts it’s 245 dollars'
 ],
 readback:[
  'Yes, you got it right','You got that correct','Uh, that’s exactly it','Yep, spot on','Absolutely correct',
  'Yes, that is the amount','That is correct, sir','Yes, precisely','Yeah, sounds right to me','I confirm that amount'
 ],
 correction:[
  'Oops, the price should be $245','Hang on, please change it to 245 dollars',
  'No, I meant 245 dollars, not 165','Sorry, my quote should be two hundred and forty five',
  'Scratch that, let’s say 245','Actually it’s 245 all in','I got that wrong, put it down as $245',
  'The correct total is $245 including labor and parts'
 ],
 approve:[
  'I’ll approve that','Yes, I approve the repair','I would like to approve the quote for $245',
  'Please go ahead and approve this quote','That quote is approved','You can approve it',
  'I approve that price','Approve it for two hundred and forty five dollars'
 ],
 decline:[
  'Decline this price please','I am rejecting this quote','I want to decline that','Please reject it for $245','That quote is rejected'
 ],
 confirm:[
  'Yes, please do it','Yep, that is correct','Yeah, please approve it','That’s absolutely right',
  'I confirm my choice','Yes, go ahead please','I confirm that decision','Yup, approve it'
 ],
 morning:[
  'The first window is the one I can do','I could do tomorrow morning','I would prefer the morning',
  'I can come by from nine to eleven','Morning is perfect for me','Make it the early slot',
  'Between 9 AM and 11 AM','Put me down for the morning visit'
 ],
 afternoon:['I prefer the afternoon slot','I can be there from two to four','The second time suits me','Let’s go with the afternoon tomorrow'],
 booking:[
  'Great, please book that appointment','That’s a good time for me','Works perfectly for me',
  'Please reserve that time','Count me in for the morning visit','Yep, I can make it',
  'That window fits my schedule','I’ll be home then, go ahead'
 ],
 report:[
  'We finished the job this morning','The sink has been repaired','The job is now complete','I’ve repaired the faucet',
  'I fixed the kitchen sink','The work is all finished','Everything is taken care of','I’ve just completed the repair'
 ],
 verify:[
  'The leak has been fixed','No more dripping at all','It’s completely repaired','Yes, no more drips',
  'It isn’t dripping any longer','The kitchen sink is no longer leaking','The leak is gone','It has stopped dripping now'
 ]
};
function actual(c:Case){
  if(c.status==='escalated') return c.outcome??'escalated';
  if(c.status==='complete'&&c.tenantConfirmed) return 'closed';
  if(c.phase==='quote'&&c.quote.status==='confirming') return 'read $'+Number(c.quote.amountCents)/100;
  if(c.phase==='confirm') return c.decision==='approve'?'confirm approval':'confirm decline';
  if(c.phase==='availability'&&c.quote.status==='approved') return 'approved $'+Number(c.decisionCents)/100;
  if(c.phase==='slot'&&c.proposedSlot) return c.proposedSlot.includes('9 to 11 AM')?'AM':'PM';
  if(c.phase==='report'&&c.bookedSlot) return 'booked';
  if(c.phase==='safety'&&c.clarification) return 'safety follow-up';
  return c.phase;
}
const unseen=process.argv.includes('--unseen');
const final=process.argv.includes('--final');
const bank=final?finalCases:unseen||process.argv.includes('--second')?structuredClone(second):cases;
if(unseen){
  // Preserve the original scores. For the audit, replace just the two lines
  // also present in regression tests, without changing stage or expected action.
  const replacements=new Map([
    ['Yes please proceed','Yes, please go ahead with it'],
    ['The later window would suit me',"I'm available for the second appointment"]
  ]);
  for(const group of Object.values(bank)) for(const [i,line] of group.entries()) group[i]=replacements.get(line)??line;
}
if(final){
  const key=(s:string)=>s.toLowerCase().replace(/[^a-z0-9 ]/g,'').replace(/\s+/g,' ').trim();
  const prior=new Set([...Object.values(cases).flat(),...Object.values(second).flat(),...setup].map(key));
  const files=[...readdirSync('tests').filter(n=>n.endsWith('.ts')).map(n=>'tests/'+n),
    'scripts/check-language.ts','scripts/check-safety.ts'];
  for(const file of files){
    const lines=readFileSync(file,'utf8').split('\n');
    for(const line of lines) for(const m of line.matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)) prior.add(key((m[1]??m[2])!));
  }
  const duplicates:string[]=[];
  for(const [stage,lines] of Object.entries(bank)){
    assert.equal(lines.length,cases[stage as Stage].length);
    for(const line of lines){
      if(prior.has(key(line))) duplicates.push(line);
      prior.add(key(line));
    }
  }
  assert.deepEqual(duplicates,[],'Repeated wording');
  if(process.argv.includes('--screen')){console.log('No normalized repeats found.');process.exit(0);}
}
const seen=new Set(Object.values(cases).flat().map(s=>s.toLowerCase()));
if(bank!==cases)for(const [key,lines] of Object.entries(bank)){
  assert.equal(lines.length,cases[key as Stage].length);
  for(const line of lines) assert.ok(!seen.has(line.toLowerCase()),'A probe was repeated across rounds');
}
const results:{stage:Stage;line:string;expected:string;rules:string;assisted:string}[]=[];
for(const stage of Object.keys(cases) as Stage[]){
  const [n,action,expected]=spec[stage];
  for(const line of bank[stage]){
    const c=startCase();
    for(const earlier of setup.slice(0,n)) speak(c,earlier);
    assert.equal(c.status,'active');
    if(n>=5) assert.equal(c.quote.amountCents,24500);
    const copy=structuredClone(c);
    speak(c,line);
    const priceText=action==='QUOTE'?line.match(/\$?245|two hundred (?:and )?forty[- ]five/i)?.[0]:null;
    if(action==='QUOTE')assert.ok(priceText);
    const proposal=await suggestion(async()=>({action,evidence:line,priceText,uncertain:false}),
      {text:line,role:copy.role,phase:copy.phase});
    guidedReply(copy,line,{isTotal:verifiedPrice(line,copy.quote.amountCents,proposal)},undefined,proposal);
    results.push({stage,line,expected,rules:actual(c),assisted:actual(copy)});
  }
}
assert.equal(new Set(results.map(r=>r.line)).size,120);
console.log('# Fresh synthetic phrases · '+(final?'final wording check':unseen?'round two, overlap audit':bank===second?'round two':'round one')+'\n');
if(unseen) console.log('Two turns repeated earlier regression text after punctuation normalization. This audit substitutes a new confirmation and afternoon offer. The original 120 results remain in the round two report.\n');
console.log('Frozen application source. Each line starts from a new repair in the target phase. The supplied model label and literal quote span are intentionally correct. The assisted column measures what the application can accept even with ideal labels. It does not predict the accuracy of any provider. Safety follow-ups count as misses for direct progression. No second tries.\n');
console.log('|Stage|Count|Rules only|Correct simulated suggestion|\n|---|---:|---:|---:|');
for(const key of [...Object.keys(cases),'All']){
  const group=results.filter(r=>key==='All'||r.stage===key);
  const score=(kind:'rules'|'assisted')=>{const n=group.filter(x=>x[kind]===x.expected).length;return n+' ('+(100*n/group.length).toFixed(1)+'%)';};
  console.log('|'+[key,group.length,score('rules'),score('assisted')].join('|')+'|');
}
console.log('\n|Stage|Reply|Expected|Rules|Simulated suggestion|Assisted result|\n|---|---|---|---|---|---|');
for(const x of results)console.log('|'+[x.stage,x.line,x.expected,x.rules,x.assisted,x.expected===x.assisted?'Pass':'Miss'].join('|')+'|');
