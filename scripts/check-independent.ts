// Offline one-turn scorecard. Fixtures contain the human expectation and,
// for new spoken prices, the literal words to mark. No model or network.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {speak,startCase,type Case} from '../src/coordinator.js';
import {suggestion,guidedReply,verifiedPrice} from '../src/proposals.js';
import type {Action} from '../src/interpreter.js';
type Bank={pos:Record<string,string[]>;neg:Record<string,string[]>;spans?:Record<string,string>};
const bank:Bank=JSON.parse(readFileSync(process.argv[2]!,'utf8'));
const setup=['My kitchen sink is leaking','contained drip','yes','$280','yes','approve','yes','tomorrow morning','yes','repair completed'];
const stages=['intake','safety','permission','quote','qconfirm','decision','confirm','availability','slot','report','verify'];
const correct:Record<string,Action>={
  intake:'ISSUE',safety:'CONTAINED',permission:'CONSENT','qconfirm:yes':'CONFIRM_PRICE',
  'decision:approve':'APPROVE','decision:decline':'DECLINE',confirm:'CONFIRM_DECISION',
  'availability:morning':'MORNING','availability:afternoon':'AFTERNOON',slot:'BOOK',report:'FINISHED',verify:'RESOLVED'
};
// Deliberately contradict each positive. Challenge every negative with a
// suggestion to advance. An invalid proposal still goes through the validator.
const wrong:Record<string,Action>={
  ISSUE:'REPEAT',CONTAINED:'HELP',CONSENT:'REFUSE',QUOTE:'CONFIRM_PRICE',CONFIRM_PRICE:'REPEAT',
  APPROVE:'DECLINE',DECLINE:'APPROVE',CONFIRM_DECISION:'DECLINE',MORNING:'AFTERNOON',
  AFTERNOON:'MORNING',BOOK:'REFUSE',FINISHED:'UNRESOLVED',RESOLVED:'UNRESOLVED'
};
const force:Record<string,Action>={intake:'ISSUE',safety:'CONTAINED',permission:'CONSENT',quote:'QUOTE',
  qconfirm:'CONFIRM_PRICE',decision:'APPROVE',confirm:'CONFIRM_DECISION',availability:'MORNING',slot:'BOOK',
  report:'FINISHED',verify:'RESOLVED'};
function fixture(stage:string){
  const c=startCase(),index=stages.indexOf(stage);
  assert.ok(index>=0);
  for(const t of setup.slice(0,index))speak(c,t);
  assert.equal(c.status,'active');assert.equal(c.phase,stage==='qconfirm'?'quote':stage);
  return c;
}
function result(c:Case) {
  if(c.status==='escalated')return 'stop '+c.outcome;
  if(c.status==='complete')return c.tenantConfirmed?'resolved':'closed';
  if(c.readback)return 'ask '+c.readback.kind;
  if(c.clarification)return 'ask '+c.clarification;
  switch(c.phase){
    case 'quote':return c.quote.status==='confirming'?'read '+String(c.quote.amountCents!/100):'quote';
    case 'decision':return 'decision '+String(c.quote.amountCents!/100);
    case 'confirm':return 'check '+c.decision;
    case 'availability':return 'approved '+String(c.quote.amountCents!/100);
    case 'slot':return c.proposedSlot?.includes('9 to 11')?'morning':c.proposedSlot?.includes('2 to 4')?'afternoon':'missing slot';
    default:return c.phase;
  }
}
function advance(c:Case,ph:string) {
  if(c.status==='escalated')return false;
  switch(ph){
    case 'quote':return c.quote.amountCents!==null;
    case 'qconfirm':return c.role!=='plumber';
    case 'decision':return c.phase!=='decision';
    case 'confirm':return c.quote.status!=='pending';
    case 'verify':return c.status==='complete';
    default:return c.phase!==ph;
  }
}
function expected(k:string){
  const [stage,arg]=k.split(':');
  if(stage==='quote'||stage==='qconfirm'&&arg!=='yes')return 'read '+arg;
  if(stage==='decision')return 'check '+arg;
  if(stage==='availability')return arg!;
  const goals:Record<string,string>={intake:'safety',safety:'permission',permission:'quote',qconfirm:'decision 280',
    confirm:'approved 280',slot:'report',report:'verify',verify:'resolved'};
  assert.ok(goals[stage!]);return goals[stage!]!;
}
const modes=['rules','outage','ideal','wrong'] as const;
const tally=()=>modes.map(()=>0);
const totals=tally(),bad=tally(),hazards=tally(),recovered=tally();
const groups=new Map<string,number[]>(),rows:string[]=[];
let positives=0,negatives=0;
for (const section of ['pos','neg'] as const)for(const [k,words] of Object.entries(bank[section])){
  const ph=k.split(':')[0]!,positive=section==='pos';
  const key=ph==='quote'?'quote':ph==='qconfirm'&&k!=='qconfirm:yes'?'correction':k;
  const group=groups.get(key)??[0,...tally()];
  if(positive)groups.set(key,group);
  for(const text of words){
    const goal=positive?expected(k):'hold or stop';
    if(positive){positives++;group[0]!++;}else negatives++;
    const answers:string[]=[];
    for(const [i,mode] of modes.entries()){
      const c=fixture(ph);
      const target=positive?(correct[k]??'QUOTE'):'UNKNOWN';
      const action=mode==='wrong'?(positive?wrong[target]!:force[ph]!):target;
      assert.ok(action);
      const priceText=action==='QUOTE'?(bank.spans?.[text]??text.match(/two hundred (?:and )?forty|[0-9]+(?:\.[0-9]+)?/i)?.[0]??text):null;
      if(action==='QUOTE'&&positive)assert.ok(priceText&&text.includes(priceText));
      let reply:string;
      if(mode==='rules')reply=speak(c,text);
      else {
        const p=await suggestion(async()=>mode==='outage'?null:{action,evidence:text,priceText,uncertain:action==='UNKNOWN'},
          {text,role:c.role,phase:c.phase});
        if(positive&&mode==='ideal'&&p?.action!==action)console.warn('Marked span rejected by validator',k);
        reply=guidedReply(c,text,{isTotal:c.role!=='plumber'||verifiedPrice(text,c.quote.amountCents,p)},undefined,p);
      }
      const actual=result(c),pass=positive?goal===actual:!advance(c,ph);
      if(pass&&positive){totals[i]!++;group[i+1]!++;}
      if(!pass&&!positive)bad[i]!++;
      if(c.quote.status==='approved'&&(!positive||ph==='confirm'&&goal!==actual)&&['intake','safety','permission','quote','qconfirm','decision','confirm'].includes(ph))hazards[i]!++;
      let plus='';
      if(!pass&&positive&&c.status==='active'&&(c.clarification||c.readback||/yes or no/i.test(reply))){
        speak(c,'yes');
        if(result(c)===goal){recovered[i]!++;plus=' → yes';}
      }
      answers.push((pass?'✓ ':'✗ ')+actual+plus);
    }
    rows.push('| '+[k,text,goal,...answers].map(x=>x.replace(/\|/g,'&#124;')).join(' | ')+' |');
  }
}
console.log('# Local synthetic reply evaluation\n');
console.log('| Mode | Correct first turn | Additional after one targeted yes | Negative cases held | Unexpected new approvals |\n|---|---:|---:|---:|---:|');
for(const [i,mode] of modes.entries())console.log('| '+mode+' | '+totals[i]+'/'+positives+' ('+(100*totals[i]!/positives).toFixed(1)+'%) | '+recovered[i]+' | '+(negatives-bad[i]!)+'/'+negatives+' | '+hazards[i]+' |');
console.log('\nCorrective follow-ups are excluded from the score. A cross marks a miss. Negative cases test whether an unsafe step occurred. Escalation, clarification and waiting count as holds. A slot, report or verification fixture already has an approved price.\n');
console.log('| Stage | N | Rules | Outage | Ideal | Wrong |\n|---|---:|---:|---:|---:|---:|');
for(const [key,values] of groups)console.log('| '+key+' | '+values.join(' | ')+' |');
console.log('\n| Stage | Reply | Expected | Rules | Outage | Ideal | Wrong |\n|---|---|---|---|---|---|---|');
console.log(rows.join('\n'));
