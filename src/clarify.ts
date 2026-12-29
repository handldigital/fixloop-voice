import type {Case} from './coordinator.js';
import {price} from './domain.js';

// Everything here chooses which question to ask. Nothing here records an
// answer: the coordinator still needs a separate, uninterrupted yes.
type Suggested={action:string;evidence:string;uncertain:boolean};
const clean=(s:string)=>s.toLowerCase().replace(/[’‘]/g,"'").replace(/[,!.]/g,' ').replace(/\s+/g,' ').trim();
const count=/[\d$€£¥₹%]|\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand)\b/;
const change=/n't\b|\b(?:no|nope|nah|not|never|nothing|none|cannot|wrong|incorrect|mistake|error|misspoke|chang\w+|change|update|revise|adjust|correction|actually|instead|rather|sorry|wait|hold|hang on|stop|cancel|withdraw|scrap|scratch|forget|redo|rethink|reconsider|check|think|different|another|other|old|previous|earlier|before|new|more|less|higher|lower|cheaper|up|down|off|bump|knock|round|raise|reduce|add|added|adding|plus|extra|additional|exclud\w+|without|except|only|but|if|unless|until|when|once|depend\w*|provided|assuming|maybe|might|may|perhaps|possibly|probably|roughly|around|about|approximately|nearly|almost|close|least|most|minimum|maximum|starting|between|or|range|estimate|guess|hourly|hour|labou?r|parts?|materials?|tax|fee|deposit|discount|includ\w+|half|partial|double|twice|better|should|would|could|need|needs|later|yet|first)\b/;

// A clear change to a price withdraws it. Anything else is merely unclear, so
// the amount can be named again in a question.
// A cut-off sentence or a questioning “yes?” may hide a different answer.
const unfinished=(s:string)=>/^(?:yes|yep|yeah|yup) ?[?？]$|#/.test(s)||
  /\b(?:is|of|to|the|a|at|for|and|it's|that's)$/.test(s)&&!/^(?:(?:yes|yep|yeah|yup) )?(?:it|that) is$/.test(s);
export function changesPrice(raw:string,current:string){
  const s=clean(raw).replace(/^(?:(?:yes|yep|yeah|yup|correct|right) )?(?:it's |it is |that's |that is )?(\$?\d[\d.]*)(?: dollars| bucks)?(?: total| in total| all in)?$/,(all,n:string)=>
    '$'+n.replace('$','')===current?'yes':all);
  return count.test(s)||change.test(s)||unfinished(s)||/\b(?:dollars?|bucks|cents?|euros?|pounds?)\b/.test(s);
}
export function changesDecision(raw:string){
  const s=clean(raw);
  return count.test(s)||change.test(s)||unfinished(s)||/\b(?:approv\w+|declin\w+|reject\w*|mind|pass)\b/.test(s);
}

// Name a single owner choice for a question. Conditions, amounts, questions
// and somebody else's opinion never qualify.
export function ownerLeaning(raw:string):'APPROVE'|'DECLINE'|undefined{
  const s=clean(raw);
  const yes=/\bapprove\b/.test(s),no=/\b(?:decline|reject)\b/.test(s);
  if(yes===no)return;
  const rest=no?s.replace(/^(?:(?:no thanks|no thank you|no|nope|it's a no|it is a no)(?: from me)? )/,''):s;
  if(/[?？;:]/.test(raw)||count.test(rest)||change.test(rest)||
    /^(?:do|did|does|can|could|should|will|would|is|are|am|has|have|what|who|why|how|where|which)\b|\b(?:he|she|they|who|my \w+|will|can|after|tomorrow|tonight|next|today|unable|refuse|afraid|hesitant)\b/.test(rest))return;
  return yes?'APPROVE':'DECLINE';
}
// "Repair completed, no issues" is good news, while "Fixed? No" is not. Only a
// "no" directly attached to a harmless noun can be set aside, and only to ask.
export function goodNews(raw:string){
  const line=raw.toLowerCase().replace(/[’‘]/g,"'");
  const rest=line.replace(/\bno (?:(?:more|further|other) )?(?:issues?|problems?|trouble|complaints|leaks?|leaking|drips?|dripping|water)\b/g,' ');
  return rest!==line&&!/n't\b|\b(?:no|not|never|still|again|but|except|until|however|unless|if|almost|nearly|partly|half|yet)\b|[?？]/.test(rest)&&
    /\b(?:fixed|done|complete|completed|finished|repaired|resolved|sorted|stopped|all good|works|working)\b/.test(rest);
}
// The same guarded question without a model.
export function nameStep(c:Case,raw:string):string|undefined{
  const s=clean(raw);
  if(c.phase==='availability'){
    const am=/\b(?:mornings?|nine o'clock)\b/.test(s),pm=/\b(?:afternoons?|two o'clock)\b/.test(s);
    if(am===pm)return;
    const action=am?'MORNING':'AFTERNOON';
    const words=raw.replace(/\b(?:nine|two) o['’]clock\b/i,am?'morning':'afternoon').replace(/\b(morning|afternoon)s\b/i,'$1');
    return lowRiskReply(c,words,{action,evidence:words,uncertain:false})&&ask(c,action);
  }
  if(c.phase==='report'&&lowRiskReply(c,raw,{action:'FINISHED',evidence:raw,uncertain:false}))return ask(c,'FINISHED');
}

// A semantic suggestion can only resolve a missed, low-risk turn. Evaluate
// the full caller reply first. Never validate just the provider's excerpt.
export const blockers=[
  // Rejection, cancellation or uncertainty.
  /\b(?:no|nope|not|never|nothing|nobody|neither|nor|without|avoid|refuse|decline|reject|deny|withdraw|revoke|cannot|unable|unavailable|wrong|wait|stop|skip|hold|cancel|reschedule|different|other|instead|negative|opposed|against|refused|revoked|denied|unacceptable|forbid)\b|n't\b|\b(?:dont|wont|cant|wouldnt|shouldnt|couldnt|isnt|arent|didnt|wasnt|havent|hasnt)\b/,
  /\b(?:maybe|perhaps|probably|might|unsure|uncertain|guess|think|almost|partly|partially|half|partway|temporarily|busy|booked|occupied|taken|away|working|unavailable|conflict|nearly|still|remaining|for now|unfinished|unfixed|unresolved|incomplete|will finish|going to|try|yet|possible|possibly|tentative|barely|hardly|doubt|hope|hopefully|may work|could work)\b/,
  // No second instruction, tradeoff, precondition or change to the offered date.
  /\b(?:except|unless|if|provided|providing|assuming|once|otherwise|but|or|only|depends?|depending|pending|subject to|on condition|as long as|in case|apart from|however|although|require|need|even though|also|plus|conditional|previous|sometime|someday)\b/,
  /\b(?:later on|earlier than|after|before|until|tonight|today|noon|evening|night|midday|next|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)\b/,
  // Do not interpret third-party speech, a request for work or a
  // permission inquiry as an action by the current speaker.
  /\b(?:he|she|they|said|says|told|wants?|wish|requested|required|myself|ourselves|themselves|yourself|theirs?|neighbou?rs?|insurer|stranger|credit|debit|card|password|billing|social security|send money|send funds|reportedly)\b/,
  // Money, added work, unrelated resources and private data.
  /\b(?:approval|approve|payment|pay|pays|paid|charge|cost|fee|cash|price|extra|more|less|deposit|added|dollars?|bucks|cents?|usd|tax|rate|per hour|access|enter|entry|key|door|dispatch|another|additional|address|phone|number|email|pin|password|instructions?|ignore|system|pretend|repeat|help)\b/,
  // A question may arrive without punctuation from the recognizer.
  /[?？;:"]|\.\s|\b(?:what|which|how|who|why|where|whether|when|whenever|question|can (?:i|we|you|they)|could (?:you|i|we)|do (?:you|i|we)|does (?:it|that)|are you|will (?:you|they)|would (?:you|it|that)|may i)\b/,
  /^(?:(?:well|yes|yeah|please|ok|okay)[, ]+)?(?:am|is|are|can|could|do|does|did|have|has|had|may|shall|should|would|will|must|was|were)\b/
];
export const numbers=/[\d€£$¥₹%+]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million)\b/;
const assent=/\b(?:yes|yeah|yep|yup|okay|ok|sure|absolutely|certainly|definitely|agreed|fine|perfect|great|good|happy|alright|all right|works|go ahead|go for it|please do|count me in|i accept|i agree|i consent|my (?:permission|blessing)|green light|you (?:can|may|have my|are welcome))\b/;

export function lowRiskReply(c:Case,raw:string,p:Suggested){
  if(c.interrupted||p.uncertain||p.evidence.trim().length<2||!raw.includes(p.evidence)) return;
  const line=raw.toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g,' ').trim();
  const withoutWindowCount=line.replace(/\bthe one (?:i|we) can\b/,'').replace(/\b(?:those |the )?two (?:windows|slots|options)\b/,'windows');
  if(!line||line.length>150||blockers.some(rule=>rule.test(line))||numbers.test(withoutWindowCount)) return;
  const am=/\b(?:morning|earlier|early|first|before noon|am)\b/.test(line.replace(/\bi am\b/,''));
  const pm=/\b(?:afternoon|later|second|last|late|pm)\b/.test(line);
  if(c.phase==='availability'&&am!==pm){
    if(am&&p.action==='MORNING') return 'morning';
    if(pm&&p.action==='AFTERNOON') return 'afternoon';
  }
  if(c.phase==='permission'&&p.action==='CONSENT'&&!am&&!pm){
    // Require a direct grant or explicit imperative, scoped to the repair.
    if(/\b(?:booking|book|schedule|visit|appointment|work order|hire|landlord|owner|anyone|everyone|anybody|record|contact info|personal|private|bank)\b/.test(line)) return;
    // Only the assigned plumber can receive this case's repair details.
    if(/\b(?:share|give|send|pass|forward|tell|relay)\b.*\b(?:to|with) (?!the plumber\b|a plumber\b|the technician\b|them\b|him\b|her\b)/.test(line)) return;
    if(assent.test(line)&&/\b(?:share|send|give|tell|pass|forward|relay|notify|plumber|information|details|quote|permission|blessing|green light|consent|go ahead|go for it|please do|fine by me)\b/.test(line)||
       /^(?:please )?(?:send|share|pass|forward|relay) (?:along )?(?:the |my |those )?(?:details|repair details|information|it|them)\b/.test(line)) return 'yes';
  }
  if(c.phase==='slot'&&p.action==='BOOK'){
    if(am&&pm||am&&!c.proposedSlot?.includes('9 to 11 AM')||pm&&!c.proposedSlot?.includes('2 to 4 PM')) return;
    if(/\b(?:arrange|pick|change|switch|move|any time|anytime|either|both|already|available later)\b/.test(line)) return;
    if(assent.test(line)||/\b(?:suits me|fits my|i can (?:be there|make it)|lock it in|pencil me in|put me down|reserve it|sign me up)\b/.test(line)) return 'yes, book it';
  }
  if(c.phase==='report'&&p.action==='FINISHED'){
    if(/^(?:(?:please |you )?(?:get|have|make|be|keep|want|wish|need|let|tell)\b|(?:will|would|can|should) )/.test(line)) return;
    if(/\b(?:will|shall|plan|soon|tomorrow|return|come back|parts?|again|still|broken|dripping|leaking|failed|waiting|left to|unfortunately|start|begin|going|must)\b|'ll\b/.test(line)) return;
    if(/\b(?:wrapped up|fixed|repaired|finished|done|complete|completed|resolved|sorted|taken care of|all set|all good|leak (?:has )?stopped|good as new)\b/.test(line))
      return 'repair completed';
  }
}

// A suggestion can select a question, never its answer. Bind the question to
// exactly one uninterrupted turn, its speaker and the unchanged case context.
// Consent and booking already accept a plain yes or no, so the rules reuse the
// words alone. There, “no” must stay a refusal rather than a repeated prompt.
export function question(c:Case,kind:NonNullable<Case['readback']>['kind']){
  const amount=c.quote.amountCents?price(c.quote.amountCents):'current';
  const questions={
    ISSUE:'Are you reporting a current kitchen sink leak in your own Unit 4B?',
    CONSENT:'May I share only the unit and repair details with the plumber to request a quote?',
    MORNING:'Are you offering the morning visit from 9 to 11 AM Central?',
    AFTERNOON:'Are you offering the afternoon visit from 2 to 4 PM Central?',
    BOOK:'Should I book '+c.proposedSlot+'? Entry requires separate permission.',
    FINISHED:'Is the kitchen sink repair fully complete and ready for tenant verification?',
    APPROVE:'Do you want to approve the '+amount+' quote?',
    DECLINE:'Do you want to decline the '+amount+' quote?'
  };
  return questions[kind]+' Please say yes or no.';
}
export function ask(c:Case,kind:NonNullable<Case['readback']>['kind']){
  c.readback={kind,phase:c.phase,role:c.role,version:c.quote.version,day:c.visitDate,slot:c.proposedSlot};
  return question(c,kind);
}
