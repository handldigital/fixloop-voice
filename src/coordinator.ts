import {confirms,leakReply,ownerCommand} from './answers.js';
import {ask,question,changesDecision,goodNews,nameStep,ownerLeaning} from './clarify.js';
import {currentIssue,interpret,riskText,offeredWindow} from './interpreter.js';
import { decide, identityQuestion, initial, interrupt, parse, price, turn, type State } from './domain.js';

export type Role = 'tenant' | 'plumber' | 'owner' | 'schedule' | 'booking' | 'work' | 'update';
type Phase = 'intake' | 'safety' | 'permission' | 'quote' | 'decision' | 'confirm' |
  'availability' | 'slot' | 'report' | 'verify' | 'acknowledge';
type Decision = 'approve'|'decline';
export interface Case {
  role: Role;
  phase: Phase;
  status: 'active'|'complete'|'escalated';
  issue: string|null;
  quote: State;
  outcome: string|null;
  permission: boolean;
  retries: number;
  attempts: number;
  turns: number;
  decision: Decision|null;
  decisionVersion: number|null;
  decisionCents: number|null;
  visitDate: string|null;
  proposedSlot: string|null;
  bookedSlot: string|null;
  workReported: boolean;
  tenantConfirmed: boolean;
  interrupted: boolean;
  cutoffs?: number;
  // Valid only for the next uninterrupted reply to a single yes/no question.
  clarification?: 'safety'|'verify';
  readback?: {phase:Phase; role:Role; version:number; kind:'CONSENT'|'MORNING'|'AFTERNOON'|'BOOK'|'FINISHED'|'ISSUE'|'APPROVE'|'DECLINE'; slot:string|null; day:string|null};
}
export interface Hints {isTotal?: boolean; intent?: string}
const issue = 'Kitchen sink leak in Unit 4B';
const safety = 'Is it a small, contained drip with no immediate danger? Say “contained drip” only if you are sure.';
const consent = 'May I share the unit and repair details with a plumber for a quote only? This gives no permission to enter.';
const hazard = 'A possible hazard needs immediate human attention. If there is immediate danger, contact local emergency services. Contact building management directly. This line cannot send help.';
const manual = 'This practice case needs human review. Please contact building management directly. No one has been dispatched.';

function escalationMessage(reason:string|null) {
  switch(reason){
    case 'Possible hazard': return hazard;
    case 'No plumber window available':
    case 'Tenant requested another window':
    case 'Tenant declined the proposed time':
      return 'The visit was not booked. Please contact building management for human review and a different time.';
    case 'Repair not completed':
    case 'Tenant reports unresolved repair':
      return 'The repair stays open for human review. Please contact building management to arrange follow-up. No payment was made.';
    case 'Price or scope needs new review':
      return 'The previous approval does not cover changes. Please contact building management for human review before proceeding.';
    case 'Caller stopped the workflow':
      return 'This practice workflow is stopped. Please contact building management directly for any further help.';
    default: return manual;
  }
}

export function startCase(id='practice'):Case {
  return {role:'tenant',phase:'intake',status:'active',issue:null,quote:initial(id),outcome:null,
    permission:false,retries:0,attempts:0,turns:0,decision:null,decisionVersion:null,decisionCents:null,
    visitDate:null,proposedSlot:null,bookedSlot:null,workReported:false,tenantConfirmed:false,interrupted:false};
}

function clearDecision(c:Case) {
  c.decision=null;
  c.decisionVersion=null;
  c.decisionCents=null;
  if(c.phase==='confirm') c.phase='decision';
}
function escalate(c:Case,reason:string) {
  if(c.quote.status!=='approved'&&c.quote.status!=='declined') clearDecision(c);
  c.status='escalated';
  c.outcome=reason;
  return escalationMessage(reason);
}
function stage(c:Case,role:Role,phase:Phase) {
  if (role!==c.role) {
    c.attempts=0;
    c.turns=0;
  }
  c.role=role;
  c.phase=phase;
  c.cutoffs=0;
  c.interrupted=false;
  c.retries=0;
}
function retry(c:Case,reply:string) {
  return ++c.retries>=3 ? escalate(c,'Repeated unclear responses') : reply;
}
// Count cutoffs separately from misunderstood speech. A fresh, uninterrupted
// answer can still succeed. Never infer assent from partial playback metadata.
function reask(c:Case,question:string) {
  c.interrupted=false;
  c.cutoffs=(c.cutoffs??0)+1;
  if(c.cutoffs>=4) return escalate(c,'Repeated interrupted replies');
  return (c.cutoffs===1?'':c.cutoffs===2?'Please wait. ':'After I finish, ')+question;
}
function current(c:Case) {
  return c.quote.amountCents ? price(c.quote.amountCents) : 'an unconfirmed total';
}

// Unit 4B is a synthetic Central time property. Advance the calendar day, not
// the clock by 24 hours, so the windows survive daylight-saving changes.
const propertyDay=new Intl.DateTimeFormat('en-US',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'});
const spokenDay=new Intl.DateTimeFormat('en-US',{timeZone:'UTC',weekday:'long',month:'long',day:'numeric',year:'numeric'});
function tomorrow() {
  const {year,month,day}=Object.fromEntries(propertyDay.formatToParts(Date.now()).map(({type,value})=>[type,Number(value)]));
  if(!year||!month||!day) return null;
  return new Date(Date.UTC(year,month-1,day+1)).toISOString().slice(0,10);
}
function slot(day:string,window:'morning'|'afternoon') {
  return spokenDay.format(new Date(day+'T00:00:00Z'))+', '+(window==='morning'?'9 to 11 AM':'2 to 4 PM')+' Central time';
}

// Only allow the next role to act on an intact, committed decision. This
// also fails closed for old practice cases awaiting an approval acknowledgment.
function validFollowUp(c:Case,day:string|null) {
  const event=c.quote.events.at(-1);
  if(!c.permission||c.issue!==issue||!c.decisionCents||c.decisionCents!==c.quote.amountCents||
     c.decisionVersion!==c.quote.version||event?.actor!=='owner'||event.type!==c.quote.status||
     event.amountCents!==c.decisionCents||event.version!==c.decisionVersion||c.tenantConfirmed!==false) return false;
  if(c.quote.status==='declined') return c.role==='update'&&c.phase==='acknowledge'&&c.decision==='decline'&&
    c.outcome==='declined'&&!c.visitDate&&!c.proposedSlot&&!c.bookedSlot&&!c.workReported;
  if(c.quote.status!=='approved'||c.decision!=='approve'||c.outcome!=='approved'||!c.visitDate||
     !/^\d{4}-\d{2}-\d{2}$/.test(c.visitDate)||!Number.isFinite(Date.parse(c.visitDate))||
     new Date(c.visitDate).toISOString().slice(0,10)!==c.visitDate) return false;
  if(c.role==='schedule') return c.phase==='availability'&&!!day&&c.visitDate<=day&&!c.proposedSlot&&!c.bookedSlot&&!c.workReported;
  if(c.proposedSlot!==slot(c.visitDate,'morning')&&c.proposedSlot!==slot(c.visitDate,'afternoon')) return false;
  if(c.role==='booking') return c.phase==='slot'&&!!day&&c.visitDate<=day&&!c.bookedSlot&&!c.workReported;
  if(c.bookedSlot!==c.proposedSlot) return false;
  return (c.role==='work'&&c.phase==='report'&&c.workReported===false)||
    (c.role==='update'&&c.phase==='verify'&&c.workReported===true);
}
function expired(c:Case,day:string|null):day is string {
  return (c.role==='schedule'||c.role==='booking')&&!!day&&!!c.visitDate&&c.visitDate<day;
}
function windows(day:string) {
  return 'Are you available on '+spokenDay.format(new Date(day+'T00:00:00Z'))+
    ', morning 9 to 11 AM or afternoon 2 to 4 PM Central time? The tenant must confirm the window.';
}
function renewalPrompt(day:string) {
  return 'The date changed. '+windows(day);
}
function followUp(c:Case) {
  return c.role==='schedule'||c.role==='booking'||c.role==='work'||c.role==='update'||
    c.quote.status==='approved'||c.quote.status==='declined';
}
function prompt(c:Case):string {
  switch(c.phase){
    case 'intake': return 'What repair do you need in Unit 4B?';
    case 'safety': return safety;
    case 'permission': return consent;
    case 'quote': return c.quote.amountCents
      ? 'I heard '+current(c)+' total. Is that correct?'
      : 'For a kitchen sink leak in Unit 4B, what is your total in dollars, including parts and labor?';
    case 'decision': return 'The plumber confirmed '+current(c)+' for the kitchen sink leak in Unit 4B. Say approve or decline. I will read your choice back first.';
    case 'confirm': return 'You chose to '+c.decision+' the '+current(c)+' quote for Unit 4B. This records your decision only. Is that correct?';
    case 'availability': return 'The owner approved '+current(c)+' for the Unit 4B kitchen sink. '+windows(c.visitDate!);
    case 'slot': return 'The owner approved the kitchen sink repair. The plumber offered '+c.proposedSlot+'. Does that work for you? Say “yes, book it” or “no”. Entry requires separate permission.';
    case 'report': return 'For this rehearsal, assume the Unit 4B visit on '+c.bookedSlot+' has passed. Was the kitchen sink repair completed at the approved '+current(c)+'? Say “repair completed” or “still pending”.';
    case 'verify': return 'The plumber reports the kitchen sink repair is complete. Can you confirm the leak is fixed, or is it still leaking?';
    case 'acknowledge': return 'The owner declined the repair quote. No work is scheduled. Please follow up with building management. Did you get this update?';
  }
}
export function greetingFor(c:Case):string {
  if(c.status==='escalated') return escalationMessage(c.outcome);
  if(c.status==='complete') return c.tenantConfirmed
    ? 'You confirmed the leak is fixed. The practice case is closed. No payment has been made.'
    : 'Your acknowledgment is recorded. No visit has been scheduled.';
  if(followUp(c)){
    const day=tomorrow();
    if(!validFollowUp(c,day)) return manual;
    if(expired(c,day)) return c.role==='schedule'?renewalPrompt(day)
      :'The previous time expired. A new plumber offer or human review is needed. No visit is booked.';
  }
  return 'This is FixLoop’s automated practice line. '+prompt(c);
}

// An interrupted readback is never a decision. The current price may be repeated
// but a bare yes cannot confirm a price whose readback was cut short.
export function interruptCase(c:Case,discardUnchecked=false):void {
  if(c.status!=='active') return;
  if(c.role==='owner') clearDecision(c);
  if(c.role==='plumber') interrupt(c.quote,discardUnchecked);
  delete c.clarification;
  delete c.readback;
  c.interrupted=true;
}

// The caller of this function owns scheduling. It must not redial a terminal case.
export function unavailable(c:Case,discardUnchecked=false):string {
  if(c.status!=='active') return greetingFor(c);
  interruptCase(c,discardUnchecked);
  if(++c.attempts>=2) return escalate(c,c.role+' unavailable');
  return 'No response recorded. One more attempt is available.';
}

function normalize(text:string) {
  return text.toLowerCase().replace(/[’‘]/g,"'").replace(/[,!]/g,' ').replace(/\s+/g,' ').trim().replace(/\.$/,'');
}
function risky(text:string) {
  // Match the whole hazard report before interpreting consent or a price.
  const remaining=riskText(text);
  if(/\b(?:soaking|submerged|rushing|spurting|sprinkling|spouting|spraying|hissing|rotten eggs?|burnt smell|hot water|light fixtures?|breaker|shorted|tingling|dizzy|dizziness|unconscious|unresponsive|bleeding|can't breathe|cannot breathe|trouble breathing)\b/.test(remaining))
    return true;
  if(/\b(?:water(?:'s| is)? (?:rising|running across|on (?:the )?floor|coming through|reaching)|leak(?:'s| is)? (?:growing|worse|out of control)|not (?:safe|contained)|isn't (?:safe|contained)|no longer contained)\b/.test(remaining))
    return true;
  return /\b(?:emergenc(?:y|ies)|urgent|danger(?:ous)?|unsafe|hazards?|electri\w*|power|wires?|wiring|outlets?|sockets?|sparks?|sparking|short circuit|shock\w*|smoke|smoking|flames?|fire|burning|gas|carbon monoxide|fumes?|sewage|sewer|flood\w*|overflow\w*|burst|gushing|spraying|uncontrolled|uncontained|spreading|pouring|ceiling|injur\w*|hurt|scald\w*|standing water|water(?:\x27s| is)? everywhere|water all over|water near|pooling|steaming|fast leak|heavy leak|large leak|major leak|won't stop|getting bigger|getting faster|water is rising|rapidly|can't stop|cannot stop|getting worse)\b/.test(remaining);
}
const unclear=/\b(?:maybe|might|possibly|probably|perhaps|not sure|unsure|could be|i think|i guess|can't tell|cannot tell|don't know|do not know|unclear|not safe|not contained|isn't contained|not certain)\b/;
const permissionQuestion=/^(?:what (?:does this|does that|am i) (?:allow|mean|include|authorizing)|does (?:this|that) (?:approve entry|allow entry|authorize work)|can (?:the plumber|you|they|i) (?:enter|come in|start|start work|begin work)|is (?:this|the work) approved|will i be charged|do i have to pay)\??$/;
const quoteQuestion=/^(?:did (?:the (?:quote|price)|it) change|was (?:it|the quote) (?:changed|corrected|revised)|what (?:changed|was the original quote)|why (?:is it|did it) (?:change|higher))\??$/;
const assistance=/\b(?:human|manager|representative|operator|real person|(?:talk|speak) (?:to|with) (?:someone|(?:the |my )?(?:landlord|owner|supervisor|property manager)))\b/;
const repeat=/^(?:(?:can|could|would) you )?(?:please )?(?:repeat(?: (?:that|the amount|the quote|the question|the update))?|say (?:it|that) again|come again|how much|what was the (?:amount|price|quote|total)|read (?:it|that) back|pardon)(?: please)?\??$/;
const help=/^(?:help|what do (?:i do|you need)|what should i say|how does (?:it|this) work|what happens next|which (?:unit|repair|job)(?: is this)?|who is this)\??$/;
const yes=/^(?:(?:yes|yep|yeah|yup)(?: (?:please(?: go ahead)?|go ahead|(?:i )?confirm|(?:that's|that is) (?:correct|right)))?|correct|(?:that's|that is) (?:correct|right)|confirm|confirmed|i confirm)$/;
const no=/^(?:no|nope|no thanks|no thank you|do not|don't|negative|that's wrong|that's not right|incorrect)$/;
const cancel=/\b(?:cancel|stop calling|stop the call|stop this|hang up|don't call|do not call|take me off (?:the|your) list|never ?mind|(?:withdraw|revoke) (?:my )?(?:permission|consent))\b|^(?:please )?stop(?: please)?$/;
const unavailableReply=/\b(?:i'm unavailable|i am unavailable|not available|can't talk|cannot talk|call (?:me )?back|call (?:me )?later|leave a message|voicemail|wrong number|can't take (?:the|this) job|cannot take (?:the|this) job|can(?:not|'t) do (?:it|this)|not interested)\b/;
const clarifyLeak='Has the leak stopped completely? Please say yes or no.';
const clarifySafety='Is the drip contained with no immediate danger? Please say yes or no.';
function intake(c:Case,text:string) {
  if(c.phase==='intake'){
    if(!currentIssue(text))
      return retry(c,'I can only take a kitchen sink leak in Unit 4B on this line. Please describe what is leaking.');
    c.issue=issue;
    stage(c,'tenant','safety');
    return safety;
  }
  if(c.phase==='safety'){
    const clear=/^(?:(?:yes|it's|it is|the leak is|just|only) )*(?:a )?(?:small |slow |minor )?(?:contained (?:drip|leak)|contained|(?:small|slow|minor) drip|(?:drip|dripping) (?:in|into) (?:a |the )?bucket)(?: (?:with |and )?no (?:immediate )?danger)?$/;
    if(!clear.test(text)&&text!=='yes it is contained'){
      if(no.test(text)||/\b(?:nobody knows|out of control|uncontrolled|rapid|serious leak|worse)\b/.test(text)||c.retries>0)
        return escalate(c,'Possible hazard');
      if(yes.test(text)||text==='yes it is') return retry(c,'Please describe the leak. '+safety);
      c.clarification='safety';
      return retry(c,clarifySafety);
    }
    stage(c,'tenant','permission');
    return consent;
  }
  if(/[?？]/.test(text)||/^(?:what|why|how|when|where|who|does|do i|can i|could i|if)\b/.test(text))
    return retry(c,consent);
  if(no.test(text)||/\b(?:do not|don't|won't|cannot|can't) (?:share|give|send|tell|ask|contact|allow)\b|^(?:i )?(?:refuse|decline|deny|not now|no thank you|no please don't|don't share|i'd prefer you didn't)$/.test(text)) {
    return escalate(c,'Quote request declined by tenant');
  }
  if(c.interrupted) return reask(c,'May I share unit and repair details for a quote only? No entry.');
  const grant=/^(?:yes )?(?:please )?(?:request (?:a |the )?quote|ask (?:a |the )?plumber for a quote|share (?:the |my )?(?:repair )?details|i agree|i consent|you may|go ahead)(?: please)?$/;
  if(!grant.test(text)&&text!=='yes')
    return retry(c,'I need your explicit permission. '+question(c,'CONSENT'));
  c.permission=true;
  stage(c,'plumber','quote');
  return 'Thanks. The request is ready for a plumber quote. No visit or entry has been authorized.';
}

function plumber(c:Case,raw:string,options:Hints) {
  const intent=parse(raw);
  if(c.interrupted && intent.confirmation && (!intent.amount||intent.amount===c.quote.amountCents)) {
    return reask(c,c.quote.amountCents?current(c)+', yes?':'What is the complete total?');
  }
  c.interrupted=false;
  if(intent.amount&&!intent.confirmation) c.cutoffs=0;
  turn(c.quote,raw,options.isTotal!==false);
  if(c.quote.status==='pending'){
    stage(c,'owner','decision');
    return 'Thank you. The '+current(c)+' total is ready for owner review. Please wait before starting any work.';
  }
  const reply=c.quote.events.at(-1)!.text;
  if(!c.quote.amountCents) return retry(c,reply);
  c.retries=0;
  return reply;
}
function owner(c:Case,text:string,raw:string) {
  if(c.quote.status!=='pending'||!c.quote.amountCents) return escalate(c,'Quote no longer available');
  if(c.phase==='confirm'){
    if(c.decisionVersion!==c.quote.version||c.decisionCents!==c.quote.amountCents||!c.decision) {
      clearDecision(c);
      return 'The quote changed. '+prompt(c);
    }
    if(/^(?:pardon me|sorry\?|h+m+|um+|uh+|come again please)\??$/.test(text))
      return retry(c,'Do you confirm your choice to '+c.decision+' '+current(c)+'? Please say yes or no.');
    const repeated=text.match(/^(?:yes|yup|yep|yeah) (?:please )?(approve|decline|reject)(?: (?:it|that|the quote))?(?: please)?$/);
    if(yes.test(text)||confirms(text,'decision')||(repeated&&(repeated[1]==='approve'?'approve':'decline')===c.decision)){
      decide(c.quote,c.decisionVersion,c.decision);
      c.outcome=c.decision==='approve'?'approved':'declined';
      if(c.decision==='approve'){
        c.visitDate=tomorrow();
        if(!c.visitDate) return escalate(c,'Visit date unavailable');
        stage(c,'schedule','availability');
        return 'The '+current(c)+' quote is approved. Next we’ll ask the plumber for a time. No visit, entry or payment has been arranged.';
      }
      stage(c,'update','acknowledge');
      return 'Your decision is recorded. The tenant update is ready. No visit, entry or payment has been arranged.';
    }
    // An unclear reply repeats the exact choice. Only a new yes records it.
    if(text&&!changesDecision(raw))
      return retry(c,'Do you confirm your choice to '+c.decision+' '+current(c)+'? Please say yes or no.');
    clearDecision(c);
    if(no.test(text)) return 'I cleared your choice. '+prompt(c);
  }
  const choice=ownerCommand(text).match(/^(approve|decline|reject)(?: (?:(?:the|this|that) (?:repair )?quote|it|that))?(?: (?:for )?(.+))?$/);
  if(choice) {
    // An explicitly named price must be the exact current price.
    if(choice[2]){
      const amount=parse(choice[2]);
      if(amount.amount!==c.quote.amountCents||amount.confirmation||/\b(?:no|not|actually|meant|said|sorry|correction|wait|instead|hold|change|make)\b/.test(choice[2]))
        return retry(c,'Please check the total. '+prompt(c));
    }
    c.decision=choice[1]==='approve'?'approve':'decline';
    c.decisionVersion=c.quote.version;
    c.decisionCents=c.quote.amountCents;
    stage(c,'owner','confirm');
    return prompt(c);
  }
  const leaning=ownerLeaning(raw);
  if(leaning) return retry(c,ask(c,leaning));
  return retry(c,'No decision recorded. '+prompt(c));
}

const acceptSlot=/^(?:yes(?: please)?|yeah|yep|(?:yes )?(?:please )?(?:book (?:it|that|that slot|the appointment)|that works(?: for me)?|that time works|that is fine|i can make it|i accept|i confirm the slot)(?: please)?)$/;
const completed=/^(?:yes )?(?:(?:(?:it's|it is) )?all (?:done|fixed|finished)|everything is (?:done|fixed|complete)|(?:the )?(?:repair|job|work)(?: is| has been)? (?:done|complete|completed|finished)|i (?:fixed (?:it|the leak|the sink)|completed (?:the )?(?:repair|work|job))|it's done|it is done|it's fixed|it is fixed|the leak is fixed)$/;
const fixed=/^(?:yes )?(?:(?:the |my )?(?:leak|sink|kitchen sink|problem|issue|it)(?: is|'s| has been) (?:fixed|resolved|repaired)|(?:the leak|the drip|it) (?:has )?stopped|(?:it|the sink|the kitchen sink)(?: is|'s) no longer (?:dripping|leaking)|no more (?:leaks?|drips?|leaking|dripping)|fixed)$/;
const declines=/\b(?:can't|cannot|won't|wouldn't|don't|doesn't|does not|do not|decline|reject|unavailable|reschedule|different time|another time|neither|not available|not free|not then|not possible|not good|not okay|not ok|not convenient|not now|not tomorrow|not work|not going to|no thanks)\b/;
const unresolved=/\b(?:(?:there is|there's|i see) (?:a )?(?:small |slow |minor )?(?:leak|drip)|not (?:yet|fixed|done|finished|complete|completed|resolved|repaired|working)|isn't|wasn't|never (?:came|arrived|fixed)|no show|didn't|did not|still (?:broken|pending|leaks?|leaking|drips?|dripping|wet)|leaking again|started again|incomplete|unresolved|unfinished|pending|not repaired|broken|parts needed|need (?:a |another |more )?parts?)\b/;

function afterDecision(c:Case,text:string,interrupted:boolean,raw:string,newDay?:string,authorizedVendor?:string) {
  if(c.phase==='acknowledge'){
    if(interrupted) return prompt(c);
    if(yes.test(text)||/^(?:got it|i got it|understood|i understand|thanks|thank you|acknowledged|i received (?:it|the update))$/.test(text)){
      c.status='complete';
      return 'Thank you. Your acknowledgment is recorded. No visit has been scheduled.';
    }
    return retry(c,prompt(c));
  }
  // A new price or new scope must never inherit the original approval.
  if(/[$€£]|\b(?:dollars?|cents?|bucks|extra|additional|surcharge|more money|costs? more|amount|price|quote|total|another unit|different unit|bathroom|toilet|laundry|shower|basement|garage|outside)\b/.test(text)||
     /\b(?:unit|apartment|apt|flat) (?!4 ?b\b|four b\b)/.test(text)||
     parse(text).amount!==null) return escalate(c,'Price or scope needs new review');
  if(!newDay&&!interrupted&&(c.role==='work'||c.role==='update')&&!fixed.test(text)&&!completed.test(text)&&
     !declines.test(text)&&!unresolved.test(text)&&goodNews(raw)){
    if(c.role==='work') return retry(c,ask(c,'FINISHED'));
    c.clarification='verify';
    return retry(c,clarifyLeak);
  }
  if(no.test(text)||(/\bno\b/.test(text)&&!fixed.test(text))||declines.test(text)||unresolved.test(text)){
    if(c.role==='schedule') return escalate(c,'No plumber window available');
    if(c.role==='booking') return escalate(c,'Tenant declined the proposed time');
    if(c.role==='work') return escalate(c,'Repair not completed');
    return escalate(c,'Tenant reports unresolved repair');
  }
  if(newDay){
    // A tenant cannot offer a time on the plumber's behalf. Only the
    // directory-backed workflow may route an expired tenant leg back to them.
    const tenant=c.role==='booking';
    if(tenant&&(!authorizedVendor||authorizedVendor!==c.quote.repair.contractor))
      return escalate(c,'Expired offer needs a verified plumber');
    c.visitDate=newDay;
    c.proposedSlot=null;
    stage(c,'schedule','availability');
    return tenant?'That time expired. We need a new offer from the plumber. No visit is booked.':renewalPrompt(newDay);
  }
  if(interrupted) return prompt(c);
  if(c.role==='schedule'){
    const choice=offeredWindow(text);
    if(!choice) return retry(c,nameStep(c,raw)??'I need one available window. '+prompt(c));
    c.proposedSlot=slot(c.visitDate!,choice);
    stage(c,'booking','slot');
    return 'I’ll offer the tenant '+c.proposedSlot+'. Please wait for confirmation. This does not authorize entry.';
  }
  if(c.role==='booking'){
    const choice=offeredWindow(text);
    if(choice&&slot(c.visitDate!,choice)!==c.proposedSlot)
      return escalate(c,'Tenant requested another window');
    const confirmsWindow=choice&&(/^(?:yes |i can )/.test(text)||/ (?:works(?: for me)?|is fine|is good)$/.test(text));
    if(!acceptSlot.test(text)&&!confirmsWindow) return retry(c,'The visit is still unconfirmed. '+question(c,'BOOK'));
    c.bookedSlot=c.proposedSlot;
    stage(c,'work','report');
    return 'You confirmed '+c.bookedSlot+' for this practice visit. Entry still needs separate permission.';
  }
  if(c.role==='work'){
    if(!completed.test(text)) return retry(c,nameStep(c,raw)??'I need a clear repair status. '+prompt(c));
    c.workReported=true;
    stage(c,'update','verify');
    return 'I recorded your repair report. The tenant must verify the fix before we close the case.';
  }
  if(!fixed.test(text)){
    c.clarification='verify';
    return retry(c,clarifyLeak);
  }
  c.tenantConfirmed=true;
  c.outcome='resolved';
  c.status='complete';
  return greetingFor(c);
}

export function speak(c:Case,raw:string,options:Hints={},authorizedVendor?:string):string {
  if(c.status!=='active') return greetingFor(c);
  if(raw.length>500) return escalate(c,'Possible hazard');
  const followUpQuestion=c.clarification,readback=c.readback;
  delete c.clarification;
  delete c.readback;
  const symptom=c.phase==='verify'?leakReply(raw):undefined;
  const normalized=normalize(raw);
  const meaning=interpret(c.phase,raw);
  let text=meaning.text;
  if(symptom==='ongoing') text='still leaking '+normalized;
  const pausedDanger=/\bno\s*[,.;:!…–—-]+\s*(?:sparks?|fire|flooding|smoke|injuries|hazards?|danger|gas)\b/i.test(raw);
  if(pausedDanger||risky(text)||options.intent==='HAZARD')
    return escalate(c,'Possible hazard');
  if(++c.turns>18) return escalate(c,'Conversation limit reached');
  // Separate uncertainty about containment from an actual danger report.
  // Only a new, explicit answer may satisfy the follow-up.
  if(c.role==='tenant'&&unclear.test(text)&&c.phase!=='permission'){
    if(c.phase==='intake')return retry(c,'Is your own kitchen sink leaking now? Please describe what you see.');
    if(c.retries>0)return escalate(c,'Possible hazard');
    c.clarification='safety';
    return retry(c,clarifySafety);
  }
  if(identityQuestion(text)) return 'I’m FixLoop’s automated assistant. '+greetingFor(c).replace(/^This is FixLoop’s automated practice line\. /,'');
  if(assistance.test(text)||options.intent==='HUMAN') return escalate(c,'Human assistance requested');
  if(cancel.test(text)) {
    if(c.role==='tenant'||c.role==='booking'||c.role==='update') c.permission=false;
    return escalate(c,'Caller stopped the workflow');
  }
  if(unavailableReply.test(text)) return escalate(c,c.role+' unavailable');
  if(c.role!=='tenant'&&(!c.permission||c.issue!==issue)) return escalate(c,'Missing permission or unsupported issue');
  if(followUp(c)){
    const day=tomorrow();
    if(!validFollowUp(c,day)) return escalate(c,'Stale decision or visit details');
    if(expired(c,day)) return afterDecision(c,text,c.interrupted,raw,day,authorizedVendor);
  }
  if(readback&&readback.role===c.role&&readback.phase===c.phase&&readback.version===c.quote.version&&
    readback.slot===c.proposedSlot&&readback.day===c.visitDate&&!c.interrupted){
    if(/^(?:yes|yep|yeah|yup|yes please|yes that's right|yes that is correct)$/.test(normalized)){
      const canonical={CONSENT:'yes',MORNING:'morning',AFTERNOON:'afternoon',BOOK:'yes',FINISHED:'repair completed',
        ISSUE:'kitchen sink leak',APPROVE:'approve',DECLINE:'decline'};
      text=canonical[readback.kind];
    }else if(no.test(normalized)&&readback.kind!=='CONSENT'&&readback.kind!=='BOOK'){
      // Declining a proposed interpretation usually reopens its question.
      // Permission and booking are direct requests. Their normal refusal
      // handlers below must end the request even after an assisted readback.
      return prompt(c);
    }
  }
  if(symptom==='unclear'){
    c.clarification='verify';
    return retry(c,clarifyLeak);
  }
  if(!c.interrupted&&followUpQuestion===c.phase&&yes.test(normalized)){
    if(followUpQuestion==='safety') text='contained drip';
    if(followUpQuestion==='verify') text='the leak is fixed';
  }
  if(quoteQuestion.test(text)&&c.role==='owner'){
    const first=c.quote.events.find(e=>e.type==='quoted')?.amountCents;
    const changed=first&&first!==c.quote.amountCents
      ? 'The first price was '+price(first)+'. Only the corrected total is eligible for review. '
      : 'The confirmed price is the one under review. ';
    return changed+prompt(c);
  }
  if(permissionQuestion.test(text)){
    return 'No entry or payment is authorized on this line. '+prompt(c);
  }
  // Model hints can explain a question, never skip an unclear correction or a safety screen.
  const questionHint=(options.intent==='HELP'||options.intent==='REPEAT')&&
    /^(?:how|which|what|could you|can you|would you)\b/.test(text)&&
    !/[\d$]|\b(?:actually|change|correct|sorry|instead|no|not|wait|stop)\b/.test(text)&&
    c.phase!=='safety'&&c.role!=='plumber';
  if(repeat.test(text)||help.test(text)||questionHint||
     (followUp(c)&&/^(?:when (?:is|was) (?:the |my )?(?:visit|appointment)|what time|repeat (?:the )?(?:slot|time|window))\??$/.test(text))){
    c.interrupted=false;
    return (help.test(text)||options.intent==='HELP'?'This line collects repair information only. ':'')+prompt(c);
  }
  const interrupted=c.interrupted;
  if((interrupted||c.cutoffs)&&c.role==='owner'&&c.phase==='decision'&&yes.test(text)) return reask(c,'Say approve or decline for '+current(c)+'.');
  if(interrupted&&c.role!=='plumber'&&c.phase!=='permission') {
    c.interrupted=false;
    if(c.role==='tenant'&&c.phase!=='intake'&&yes.test(text)) return prompt(c);
  }
  if(!text) {
    if(c.role==='owner') clearDecision(c);
    if(c.role==='plumber') c.interrupted=true;
    return retry(c,'I didn’t hear a reply. '+prompt(c));
  }
  switch(c.role){
    case 'tenant': return intake(c,text);
    case 'plumber': return plumber(c,raw,options);
    case 'owner': return owner(c,text,raw);
    case 'schedule':
    case 'booking':
    case 'work':
    case 'update': return afterDecision(c,text,interrupted,raw);
  }
}
