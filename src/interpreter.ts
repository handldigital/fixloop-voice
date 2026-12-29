import {confirms,contained,conversational,leakReply,ownerCommand,permissionOrBooking,resolved,workFinished} from './answers.js';
import type {Case} from './coordinator.js';

// A meaning describes a reply, never a state change. The coordinator still
// checks the current role, interruptions, permissions, dates and price version.
export const actions={
  intake:['ISSUE'],safety:['CONTAINED'],permission:['CONSENT','REFUSE'],
  quote:['QUOTE','CONFIRM_PRICE'],decision:['APPROVE','DECLINE'],
  confirm:['CONFIRM_DECISION','APPROVE','DECLINE'],availability:['MORNING','AFTERNOON'],
  slot:['BOOK','REFUSE'],report:['FINISHED','UNRESOLVED'],verify:['RESOLVED','UNRESOLVED'],
  acknowledge:['ACKNOWLEDGE']
} as const;
export type Action=typeof actions[keyof typeof actions][number]|'UNKNOWN'|'HELP'|'REPEAT'|'HUMAN'|'HAZARD';
type Meaning={action:Action; text:string};
const clean=(s:string)=>s.toLowerCase().replace(/[’‘]/g,"'").replace(/[,!]/g,' ').replace(/\s+/g,' ').trim().replace(/\.$/,'');
const greeting=/^(?:hi|hey|hello)(?: there)? /;
const affirm=/^(?:yes|yep|yup|yeah|absolutely|certainly|definitely|okay|ok|sure|mm[- ]?hmm)(?: |$)/;
const onlyYes=/^(?:yes|yep|yup|yeah)$/;
const conditions=/[?？;$€£¥₹%]|\b(?:if|unless|but|maybe|except|until|provided|only if|instead|might|partly|almost|temporarily|depending|pending|for now|i think|i guess|not yet|at least|plus|extra|or|probably|tomorrow night|additional)\b/;

export function affirmative(raw:string,scope:'decision'|'price'){
  const s=conversational(clean(raw));
  if(conditions.test(s))return false;
  if(confirms(s,scope)||s==='sure is')return true;
  const core=s.replace(affirm,'').replace(/ (?:yes|yep|yeah|yup)$/,'');
  const yes=onlyYes.test(s.split(' ')[0]!)||/ (?:yes|yeah|yep|yup)$/.test(s);
  if(yes&&/^(?:yes|yeah|yep|yup|absolutely|certainly|definitely|mm[- ]?hmm|it is|i do|i(?:'m| am) sure|(?:i )?(?:do )?confirm(?:ed)?|(?:please )?do that|exactly that|all good|indeed)$/.test(core))return true;
  if(/^(?:(?:that|it)(?:'s| is) )?(?:all |exactly |absolutely |precisely |entirely |completely )?(?:right|correct|accurate|spot on)(?: go ahead)?$/.test(core))return true;
  if(scope==='decision')return /^(?:i do|i do confirm|i confirm my decision)$/.test(core);
  return /^(?:(?:that|it)(?:'s| is) (?:what i said|(?:the|my) (?:final )?(?:price|amount|total|quote))|sure is)$/.test(core);
}

// Canonicalize complete frames surrounding the literal amount marker. The
// money parser must still consume the entire sentence and exactly one price.
export function priceFrame(s:string){
  return s.replace(greeting,'')
    .replace(/^(?:(?:let me |please )?(?:fix|correct|revise) (?:it|that)|not quite) /,'')
    .replace(/^(?:change|set|update|revise) (?:my |the )?(?:total|price|amount|quote) to /,'')
    .replace(/^(?:(?:let's )?call (?:that|it)|(?:i|we)(?:'m|'re| am| are) at) /,'')
    .replace(/^(?:(?:the|our|my) )?(?:final |full |total )?(?:number|total|price|amount|quote|cost)(?:'s| is) (?:going to|gonna) be /,'')
    .replace(/^(?:(?:the|our|my) )?final number (?:is|will be) /,'')
    .replace(/^(?:it|that|this)'d be /,'')
    .replace(/ (?:flat|even|all told|in all)$/,' total')
    .replace(/ for the (?:entire|whole) thing$/,' for everything')
    .replace(/ with everything$/,' including everything')
    .replace(/ (?:and )?(?:it|that|this) (?:covers|includes) /,' including ')
    .replace(/ (?:that's|that is) (everything|parts and labou?r) included$/,' $1 included');
}
export function tentativeAssent(raw:string){
  const line=conversational(clean(raw).replace(/^uh huh/,'uh-huh')).replace(/^(?:uh[- ]huh|yep|yeah|yes|yup|okay|ok|sure|mm[- ]?hmm) /,'');
  return /^(?:(?:that |it )?(?:sounds|looks|seems) (?:good|fine|okay|great|about right)(?: to me)?|okay|ok|sure|fine|uh[- ]huh|all good|mm[- ]?hmm|got it|i (?:see|hear you|understand)|pardon|huh|thanks|great|perfect|that works(?: for me)?)$/.test(line);
}

// The rehearsal is for the caller's own unit. A location named as the
// occupant or a workplace is not evidence of a fault in that unit.
const otherPremises=/\b(?:at (?:my |our )?work|workplace|office|(?:upstairs|downstairs) (?:has|have|reports?|reported)|(?:upstairs|downstairs) neighbou?rs?)\b/;
const thirdParty=/\b(?:neighbou?rs?|next door|someone else|somebody else|another (?:apartment|flat|property|tenant|home)|other (?:apartment|flat|property)|(?:upstairs|downstairs) (?:tenant|flat|apartment|unit)|(?:my|our|his|her|their|a) (?:friends?|parents?|sister|brother|cousin|mother|father|aunt|uncle|daughter|son|boss|colleague|client|customer|relative|tenant|landlord)|\w+'s (?:place|apartment|house|home|flat|unit|kitchen))\b/;
export function currentIssue(s:string){
  if(otherPremises.test(s)||thirdParty.test(s)||/[?？]/.test(s)||/\b(?:if|used to|yesterday|last (?:week|month|year)|was|were|previously|resolved|repaired|no longer|all better|gone away|cleared up|fine now|dry now|okay now|ok now|now (?:fine|dry|okay|ok)|working (?:again|fine))\b/.test(s))return false;
  if(/\b(?:not|no (?:water|leak|drip|longer)|isn't|wasn't|don't|doesn't|didn't|fixed|stopped|bathroom|toilet|laundry|shower|basement|garage|outside|other unit|another unit)\b/.test(s)||/\b(?:unit|apartment|apt|flat) (?!4 ?b\b|four b\b)/.test(s))return false;
  return /\bkitchen\b/.test(s)&&/\b(?:sink|faucet|tap)\b/.test(s)&&
    (/\b(?:leak(?:ing|y|s)?|drip(?:s|ping)?)\b/.test(s)||
     /\bkitchen (?:sink|tap|faucet) has (?:some )?water (?:under(?:neath)?|beneath|below) it\b/.test(s)||
     /\bwater (?:(?:coming |running )?(?:out )?from )?(?:right |directly |just )?(?:under(?:neath)?|beneath|below) (?:my |our |the )?kitchen (?:sink|tap|faucet)\b/.test(s));
}

// Only suppress a local negated description. Remaining hazards in the same
// reply are always inspected independently before applying the meaning.
export function riskText(s:string){
  return s.replace(/\b(?:towels?|rags?|cloths?|sponges?) (?:(?:is|are) )?soaking (?:it|the (?:water|drip)) up\b/g,' ')
    .replace(/\bno (?:fire|sparks?|smoke|injuries|flooding)(?: or (?:fire|sparks?|smoke|injuries|flooding|danger))?(?= |$)/g,' ')
    .replace(/\b(?:no (?:immediate )?(?:danger|hazards?|flooding|electrical risk)|not dangerous|(?:nobody|no ?one)(?:'s| is) (?:in (?:immediate )?danger|at risk)|(?:has |'s )?stopped spreading|won't stop (?=dripping|drips?|leaking))\b/g,' ');
}
function containedDescription(s:string){
  if(contained(s))return true;
  const line=riskText(s).replace(/\s+/g,' ').trim().replace(affirm,'')
    .replace(/^(?:(?:it's|it is|there's|there are|the leak is|the drip is|just|only|really|pretty|very|a|an) )+/,'')
    .replace(/ (?:and )?(?:nothing (?:major|more)|that's all|and|with)$/,'');
  const description=line.replace(/^(?:the |a |an )/,'').replace(/ (?:going |falling )?(?:in|into) (?:my |a |the )?(?:bucket|bowl|pan|pot|cup|tray)$/,'');
  if(/^(?:(?:tiny|little|slight|minor|slow|light|small|occasional|odd|gentle) ){1,2}(?:leak|drip|trickle|drips|drops)$/.test(description))return true;
  const captured=/^(?:(?:all )?(?:going|dripping|drips?|running) (?:in|into)|contained in) (?:my |a |the )?(?:bucket|bowl|pan|container|cabinet|pot|cup|tray)$/;
  const minor=/^(?:(?:small|tiny|slight|minor|little|slow|occasional|odd|light|gentle) (?:leak|drip|trickle|one)|(?:little |slow )?trickle|(?:couple of|few) drops?(?: (?:a|every|per) (?:second|minute|hour))?|(?:fully |well |completely )?contained)$/;
  if(minor.test(line)||captured.test(line))return true;
  if(/^(?:slow|small|minor|tiny|slight|light) and i(?:'ve| have) (?:put|placed) (?:a |the )?(?:pot|pan|bowl|bucket) under it$/.test(line))return true;
  return /^(?:yes|yep|yeah) (?:everything|it)(?:'s| is) safe$/.test(s);
}
function choice(s:string){
  const normalized=s.replace(/^(?:that|the) (?:price|quote|total) is (?:fine|good|okay) (?=approve )/,'')
    .replace(/^(?:that's too (?:much|high)|i don't want it) (?=(?:decline|reject)\b)/,'')
    .replace(/^(?:i(?:'d| would) (?:rather|like to|prefer to)|let's|let us) (?:go (?:with|ahead and) )?(?=approve\b|decline\b|reject\b)/,'')
    .replace(/^(?:you have my approval|consider (?:it|that|the quote) approved|(?:the|that|this) (?:repair quote|price|amount) is approved)$/,'approve')
    .replace(/^turn (?:it|that|the quote) down$/,'decline')
    .replace(/^(approve|reject|decline) (?:this|that) one$/,'$1 it');
  return ownerCommand(normalized.replace(/^(approve|reject|decline) (?:that|this) quote$/,'$1 the quote'));
}
// Match only a full, unambiguous answer. In particular "morning or afternoon"
// and "tomorrow morning, but only after 11" are not offers.
export function offeredWindow(text:string) {
  // Resolve ordinal references only to one of the offered windows. A
  // different day, relative constraint or second choice invalidates the match.
  const ordinal=text.match(/^(?:(?:i|we)(?:'d| would| will|'ll| can) (?:take|do|make)|i(?:'m| am) (?:free|available) for|(?:i |we )?prefer|please book)? ?(?:the )?(first|second|earlier|later|early|late) (?:slot|window|appointment|time|visit)(?: (?:please|is (?:ideal|fine|great|perfect|best)(?: for me)?|works (?:well|best|better)(?: for me)?))?$/);
  if(ordinal)return /^(first|earlier|early)$/.test(ordinal[1]!)?'morning':'afternoon';
  const answer=text.replace(/^(?:yes|sure|yeah|okay|ok) /,'').replace(/^(?:i|we) (?:can|could) (?:come by|make it|do|offer|take|visit|come|be there) /,'').replace(/^(?:the )?(morning|afternoon) one /,'$1 ').replace(/^(?:yes )?(?:i (?:can|could) (?:do|come(?: by)?|make(?: it)?|be there)|i(?:'m| am) (?:available|free)) /,'')
    .replace(/^(?:yes |please )?/,'')
    .replace(/^(?:i(?:'d| would)? prefer|i(?:'ll| will) take|let's (?:go with|do)|i can (?:take|manage)|i could do) /,'')
    .replace(/ (?:(?:(?:slot|window) )?(?:works|would work|suits me)(?: best| better| well| perfectly)?(?: for me)?|is (?:fine|good|better|best|perfect)(?: for me)?|please|slot|window)$/,'')
    .replace(/^(?:tomorrow )?(?:in the |the )?/,'')
    .replace(/ tomorrow$/,'').replace(/ (?:slot|window)$/,'')
    .replace(/^between (nine|9|two|2)( ?[ap]m)? and (eleven|11|four|4)( ?[ap]m)?$/,'$1$2 to $3$4')
    .replace(/\s*[-–]\s*/g,' to ')
    .replace(/\b([ap])\.?\s*m\.?/g,'$1m');
  if(/^(?:early|earlier|first)(?: one)?$/.test(answer)&&/\b(?:window|slot)\b/.test(text))return 'morning';
  if(/^(?:late|later|second)(?: one)?$/.test(answer)&&/\b(?:window|slot)\b/.test(text))return 'afternoon';
  if(answer==='morning'||/^(?:morning )?(?:from )?(?:nine|9)(?: ?am)? to (?:eleven|11)(?: ?am)?$/.test(answer)) return 'morning';
  if(answer==='afternoon'||/^(?:afternoon )?(?:from )?(?:two|2)(?: ?pm)? to (?:four|4)(?: ?pm)?$/.test(answer)) return 'afternoon';
}
function slotName(s:string){
  const line=s.replace(affirm,'').replace(/^for my schedule /,'')
    .replace(/^(?:let's (?:say|try)|make it|i can make|i could make) /,'')
    .replace(/^(?:the |tomorrow )?/,'')
    .replace(/ (?:one|slot|window|time|visit|appointment)$/,'')
    .replace(/ (?:(?:is|are|would be|sounds?) (?:good|fine|great|perfect|best|ideal|better)|would work (?:better|best)|works)(?: for me)?$/,'')
    .replace(/ (?:slot|window|one)$/,'');
  if(/^(?:earlier|first|early|mornings?|at (?:9|nine)(?: am)?)$/.test(line))return 'morning';
  if(/^(?:later|second|late|afternoons?|at (?:2|two)(?: pm)?)$/.test(line))return 'afternoon';
}
function grant(s:string,booking:boolean){
  const order=s.replace(/^(?:yes|yep|yup|okay|ok|sure|absolutely|certainly|of course|yeah) /,'')
    .replace(/^(?:please )?(?:go (?:right )?ahead and |you (?:can|may) (?:go ahead and )?)/,'')
    .replace(/^(?:please |kindly )/,'').replace(/ (?:please|then)$/,'');
  if(permissionOrBooking(s,booking)||permissionOrBooking(order,booking))return true;
  const a=s.replace(affirm,'').replace(/^(?:please |great |fine )/,'').replace(/ (?:please|then)$/,'');
  if(/^(?:no worries(?: at all)?|i (?:don't|do not) mind|go for it|go ahead|by all means|that(?:'ll| will) work|that works(?: for me)?|okay sure|sure|happy for you to do (?:it|that))$/.test(a))return true;
  if(!booking)return /^(?:permission granted|you have my consent|(?:pass|share|send) (?:it|them|that|the details) (?:to|with) (?:them|the plumber))$/.test(a);
  return /^(?:(?:that|it)(?:'s| is) (?:good|great|perfect|fine) for me|i(?:'ll| will) be (?:home|there|available)|i can do (?:that|it|then)|see you (?:then|tomorrow)|(?:book|count|pencil) me in|that suits me)$/.test(a);
}
function completion(s:string,work:boolean){
  const core=s.replace(/^(?:perfect|great|yep|yes|yeah|yup) /,'')
    .replace(/^(i|we)( have|'ve)? (?:now|just) /,'$1$2 ')
    .replace(/ the (?:kitchen )?sink repair$/,' the repair')
    .replace(/^(?:reporting back from the job |i (?:fixed|replaced) the (?:washer|seal|tap|pipe) and |the repair went (?:fine|well) )/,'')
    .replace(/ (?:here|now|today|this (?:morning|afternoon))$/,'')
    .replace(/\b(it|everything|sink|leak|drip)'s been /,'$1 has been ')
    .replace(/\b(it|everything|sink|leak|drip)'s /,'$1 is ');
  if(work){
    if(workFinished(s)||workFinished(core))return true;
    return /^(?:(?:i|we)(?:'m|'re| am| are) |(?:it|the (?:work|repair|job|sink|tap|faucet)) (?:is|has been) )?(?:all |fully |completely )?(?:wrapped up|finished|done|fixed|repaired|complete|sorted)$/.test(core)||
    /^(?:(?:i|we)(?:'ve| have)? )?(?:just )?(?:finished|completed|repaired|fixed|wrapped up)(?: it| the (?:repair|job|sink))?$|^i got it fixed$/.test(core);
  }
  if(resolved(s)||resolved(core))return true;
  const result=core.replace(/^(?:my |our |the )?(?:kitchen )?(?:sink|faucet|tap|pipe) /,'it ')
    .replace(/ (?:completely|entirely|altogether)$/,'')
    .replace(/ (is|has) now /,' $1 ');
  if(resolved(result))return true;
  if(/^(?:(?:it|everything) is (?:totally |completely |all )?dry|(?:it is |all )?dry (?:beneath|under(?:neath)?) (?:my |the )?(?:kitchen )?sink)$/.test(core))return true;
  return /^(?:(?:the )?(?:problem|issue|leak) (?:is )?(?:solved|gone)|(?:it|the sink) (?:hasn't|has not) (?:leaked|dripped) since|(?:it|the (?:leak|drip|sink)) has (?:completely |fully )?stopped (?:dripping|leaking)|(?:it|the sink|everything) is all (?:sorted|fixed))$/.test(core);
}
export function interpret(phase:Case['phase'],raw:string):Meaning{
  const text=clean(raw);
  const s=conversational(text.replace(greeting,''));
  const as=(action:Action,words=s):Meaning=>({action,text:words});
  if(phase==='verify'&&leakReply(raw))return as('UNKNOWN',text);
  if(phase==='availability'){
    const alternative=s.match(/^(?:i (?:can't|cannot) do (?:the |tomorrow )?(morning|afternoon)|(?:the )?(morning|afternoon) (?:does not|doesn't) work) but (.+)$/);
    if(alternative){
      const offer=offeredWindow(alternative[3]!);
      if(offer&&offer!==(alternative[1]??alternative[2]))return as(offer==='morning'?'MORNING':'AFTERNOON',offer);
    }
  }
  if(conditions.test(s))return as('UNKNOWN',text);
  switch(phase){
    case 'intake':if(currentIssue(s))return as('ISSUE');break;
    case 'safety':if(containedDescription(s))return as('CONTAINED','contained drip');break;
    case 'permission':
    case 'slot':
      if(grant(s,phase==='slot'))return phase==='permission'?as('CONSENT','yes'):as('BOOK','yes');
      if(/^(?:no(?: thanks)?|nope|i (?:refuse|decline|don't agree|would prefer you didn't)|hold off(?: for now)?|.*\b(?:do not|don't|cannot|can't) (?:share|send|tell|contact|give|request|ask)\b.*|(?:yes|yeah) (?:actually )?no)$/.test(s))return as('REFUSE','no');
      break;
    case 'quote':if(affirmative(s,'price'))return as('CONFIRM_PRICE');break;
    case 'decision':{
      if(/^(?:it's|it is|this is) urgent (?:please )?approve (?:it|the quote)$/.test(s))return as('APPROVE','approve it');
      const cmd=choice(s);
      if(/^(?:approve|decline|reject)(?: (?:it|that|the quote))?$/.test(cmd))return as(cmd.startsWith('approve')?'APPROVE':'DECLINE',cmd);
      break;
    }
    case 'confirm':if(affirmative(s,'decision'))return as('CONFIRM_DECISION','yes');break;
    case 'availability':{
      const name=slotName(s)??offeredWindow(s);if(name)return as(name==='morning'?'MORNING':'AFTERNOON',name);break;
    }
    case 'report':if(completion(s,true))return as('FINISHED','repair completed');break;
    case 'verify':if(completion(s,false))return as('RESOLVED','the leak is fixed');break;
    case 'acknowledge':if(affirmative(s,'decision'))return as('ACKNOWLEDGE','yes');
  }
  return as('UNKNOWN',s);
}
