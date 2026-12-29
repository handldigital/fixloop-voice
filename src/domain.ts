import {changesPrice} from './clarify.js';
import {conversational} from './answers.js';
import {interpret,priceFrame,tentativeAssent} from './interpreter.js';
export type Status = 'collecting' | 'confirming' | 'pending' | 'approved' | 'declined';
type Kind = 'greeting' | 'speech' | 'quoted' | 'corrected' | 'confirmed' |
  'reply' | 'approved' | 'declined' | 'interrupt';
interface Entry {
  seq: number;
  at: string;
  actor: 'contractor' | 'agent' | 'owner' | 'system';
  type: Kind;
  text: string;
  amountCents: number | null;
  version: number;
}
export interface State {
  id: string;
  repair: { title: string; unit: string; contractor: string };
  status: Status;
  amountCents: number | null;
  version: number;
  events: Entry[];
}
export class Fault extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export const greeting = "Hi, I'm FixLoop's automated assistant. For the kitchen sink leak in Unit 4B, what's your total in dollars, including parts and labor?";
export function initial(id: string): State {
  const state: State = {
    id, repair: { title: 'Kitchen sink leak', unit: 'Unit 4B', contractor: 'Example Plumbing' },
    status: 'collecting', amountCents: null, version: 0, events: [],
  };
  record(state, 'agent', 'greeting', greeting);
  return state;
}
function record(s: State, actor: Entry['actor'], type: Kind, text: string) {
  s.events.push({ seq: s.events.length + 1, at: new Date().toISOString(), actor, type,
    text, version: s.version, amountCents: s.amountCents });
}
export function price(cents: number) {
  return '$' + (cents / 100).toFixed(cents % 100 ? 2 : 0);
}

const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const tens = 'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const numberToken = new RegExp('\\b(?:' + [...small, ...tens.slice(2), 'hundred', 'thousand'].join('|') + ')\\b|\\d+', 'g');

function normalize(raw: string) {
  return raw.toLowerCase().replace(/[’‘]/g, "'").replace(/[‐‑]/g, '-')
    .replace(/\s+/g, ' ').trim().replace(/[.!]$/, '').trim();
}

// Consume the entire phrase, including scale words. "Two eighty", ranges,
// and two separate amounts cannot silently collapse to a single price.
function integer(input: string): number | null {
  if (/^(?:0|[1-9]\d{0,3}|[1-9],\d{3})$/.test(input)) return Number(input.replace(',', ''));
  const parts = input.split(/[ -]/);
  let n = 0;
  for (const [scale, multiplier] of [['thousand', 1000], ['hundred', 100]] as const) {
    if (parts[1] !== scale) continue;
    const units = small.indexOf(parts[0]!);
    if (units < 1 || units > 9) return null;
    n += units * multiplier;
    parts.splice(0, 2);
    if (!parts.length) return n;
    if (parts[0] === 'and') parts.shift();
  }
  const ten = tens.indexOf(parts[0]!);
  if (ten >= 2) {
    n += ten * 10;
    parts.shift();
    if (!parts.length) return n;
  }
  if (parts.length !== 1) return null;
  const units = small.indexOf(parts[0]!);
  if (units < 0 || (!units && n) || (ten >= 2 && units > 9)) return null;
  return n + units;
}

function cents(input: string) {
  const split = input.match(/^(.+?) dollars? (?:and )?(.+?) cents?$/);
  const decimal = input.match(/^(\d[\d,]*)\.(\d{1,2})$/);
  const dollars = integer(split?.[1] ?? decimal?.[1] ?? input);
  const fraction = split ? integer(split[2]!) : Number((decimal?.[2] ?? '').padEnd(2, '0'));
  if (dollars === null || fraction === null || fraction > 99) return null;
  const total = dollars * 100 + fraction;
  return total > 0 && total <= 999999 ? total : null;
}

// Speech recognition can merge the price and its correction into one turn.
// Both sides must be valid standalone totals, with a single explicit correction.
export function parse(raw: string) {
  const text = normalize(raw);
  // “X, not Y” is directional. Parse both sides completely. A confirmation,
  // a qualifying phrase or a third price must never be treated as a correction.
  if(/^not quite[, ]+/.test(text))return singleTotal(text.replace(/^not quite[, ]+/,''));
  if (/\bnot\b/.test(text)) {
    const contrast=text.match(/^(.+?),? not (.+)$/);
    if (contrast && !contrast[1]!.includes('not')) {
      const chosen=singleTotal(contrast[1]!);
      const rejected=singleTotal(contrast[2]!);
      if (chosen.amount && !chosen.confirmation && rejected.amount && rejected.phrase==='#' &&
          rejected.amount!==chosen.amount) return chosen;
    }
    return {amount:null,confirmation:false,phrase:text};
  }
  const parts = text.split(/(?:[,!.]\s*|\s+)(?:actually|sorry|correction|i meant)\b[,!]?\s+/);
  if (parts.length === 2) {
    const before = singleTotal(parts[0]!);
    const after = singleTotal(parts[1]!);
    if (before.amount && after.amount && !before.confirmation && !after.confirmation)
      return after;
  }
  return singleTotal(text);
}

const affirmation = /^(?:(?:yes|yeah|yep|yup)(?: (?:that's |that is )?(?:right|correct))?|(?:that's |that is )?(?:right|correct))(?: #)?$/;
const confirmVerb = /^(?:yes )?(?:i )?confirm(?:ed)?(?: (?:the )?(?:total|quote))?(?: (?:is |of )?#)?$/;
const pricedConfirmation = /^(?:yes (?:it's|it is|that's|that is|the total is) #|# (?:is correct|is right|that's correct))$/;
// Consume a bounded run of repair cues before interpreting the entire price.
const fillers = /^(?:(?:so|well|uh+|um+|erm|oh|ok|okay|alright|all right) ){1,3}/;
const correction = /^(?:(?:actually|no|sorry|wait|hold on|hang on|correction|let me correct (?:that|myself)|my (?:mistake|bad)|oops|i misspoke|scratch that|let me revise that|let me|i need to correct that|i got that wrong|i made a mistake|please correct that) ){1,4}/;
const statedTotal = /^(?:the |my |our |your )?(?:final |new |corrected |revised |updated |correct |full |grand |overall )?(?:quote|total|amount|price|cost|charge|entire job|whole job|job)(?: for (?:the |this )?(?:job|repair))?(?: is| (?:comes|works) (?:out )?to| (?:will|would|should) (?:be|come to|add up to|work out to)| of|'s)? /;
const preface = /^(?:(?:please |let's |let me )?make (?:that|it)|(?:it|that|this)(?:'s|'ll be| is| (?:will|would|should) (?:actually )?(?:be|cost)|'ll cost| costs| comes (?:out )?to)|i (?:meant|said)|(?:i'll need to |i need to |please )?change (?:it|that) to|(?:i|we)(?:'d|'ll| would| will| can)? charge(?: you)?|(?:i|we)(?:'d|'ll| would| will| can| could) do (?:it|this|that|the (?:job|repair)) for) /;
// Scope can describe the whole job, both components or included taxes.
// “For tax” alone is a line item, even if there is only one number.
const inclusive = /^#(?: (?:total|in total|all[ -]in|altogether))?(?: (?:for (?:everything|(?:the )?(?:whole |entire )?(?:repair|job))|(?:including|(?:that|this|it) includes|inclusive of) (?:tax|everything)|(?:including|for|(?:that|this|it) includes|inclusive of) (?:both |all )?(?:parts and labou?r|labou?r and parts)|(?:with )?(?:(?:both |all )?(?:parts and labou?r|labou?r and parts)|tax|everything) included))?$/;

function singleTotal(text: string) {
  const invalid = {amount: null, confirmation: false, phrase: text};
  if (/[#?%€£]/.test(text)) return invalid;
  text = text.replace(/\ba (?=hundred\b)/g, 'one ');
  // An exact confirmation idiom may contain the word “one”. Recognize
  // only the complete idiom, never “one dollar” or a conditional suffix.
  const words=text.replace(/[,!]/g,' ').replace(/\s+/g,' ').trim();
  if(interpret("quote",words).action==="CONFIRM_PRICE") return {amount:null,confirmation:true,phrase:words};
  const tokens = [...text.matchAll(numberToken)];
  let amount: number | null = null;
  let phrase = text;
  if (tokens.length) {
    const start = tokens[0]!.index!;
    const last = tokens.at(-1)!;
    const end = last.index! + last[0].length;
    const prefix = text.slice(0, start).replace(/\$ ?$/, '');
    const suffix = text.slice(end);
    const units = suffix.match(/^ cents?\b/)?.[0] ?? '';
    amount = cents(text.slice(start, end) + units);
    if (!amount) return invalid;
    phrase = prefix + '#' + suffix.slice(units.length).replace(/^ (?:us )?(?:dollars?|bucks|usd)\b/, '');
  }
  phrase = phrase.replace(/[,!]/g, ' ').replace(/\s+/g, ' ').trim();
  phrase = conversational(phrase);
  const confirmation = affirmation.test(phrase) || confirmVerb.test(phrase) || pricedConfirmation.test(phrase);
  // Recognize complete scope phrases in front of the sentence, between
  // subject and verb, or following the total. Never strip an unpaired item.
  const quote = priceFrame(phrase.replace(fillers,'').replace(correction,'').replace(fillers,''))
    .replace(/\b(?:materials and labou?r|labou?r and materials)\b/,'parts and labor')
    .replace(/^(?:(?:for|on) (?:(?:the|this|that) )?(?:whole |entire )?(?:job|repair|work)|(?:for|including|with) (?:both |all )?(?:parts and labou?r|labou?r and parts|everything)|all[ -]in|in total) /,'')
    .replace(/^(.*?\b(?:total|quote|price|charge|cost|amount)) (?:including|with) (?:parts and labou?r|labou?r and parts|everything|tax) (is|will be|would be|comes to) /,'$1 $2 ')
    .replace(/ instead$/,'');
  // A speech act, a single total and an optional complete scope. These
  // frames never consume a conditional, excluded cost or second number.
  const sentence=quote
    .replace(/^(?:it|that|this)(?:'s| is) (?:going to|gonna) (?:be|cost|run you) /,'')
    .replace(/^(?:it|that|this)(?:'ll| will| would) (?:be|cost|run) (?:you )?/,'')
    .replace(/^(?:you(?:'re| are) looking at|(?:i|we)(?:'ll| will| would| can| could) (?:fix|repair|handle|finish|take care of|do|complete) (?:it|that|this|the (?:job|(?:kitchen )?sink|leak|repair|work)) for) /,'')
    .replace(/^(?:it|this|that)(?:'d| should| would| will) (?:be|come to|add up to|work out to) /,'');
  if(sentence!==quote&&inclusive.test(sentence)) return {amount,confirmation:false,phrase};
  const offer=quote.replace(/^(?:(?:let's|let us) (?:say|go with|call it)|(?:i|we)(?:'d|'ll| will| would| can)? quote(?: you)?|(?:i'm|i am|we're|we are) (?:quoting|charging)(?: you)?|(?:that|this|it) (?:works out|adds up|amounts) to|(?:that|this|it)(?:'ll| will| would) (?:come|work out|add up) to|(?:put|write) (?:me |it )?down (?:for|as)|(?:it|that) comes in at) /,'');
  if(offer!==quote&&inclusive.test(offer)) return {amount,confirmation:false,phrase};
  if (!confirmation && !inclusive.test(quote.replace(statedTotal.test(quote) ? statedTotal : preface, ''))) return invalid;
  return {amount, confirmation, phrase};
}

// Only complete identity questions qualify. An appended transfer request must
// still reach the handoff rule, even when the first sentence asks who we are.
export function identityQuestion(text:string) {
  return /^(?:are you|is this|am i (?:speaking|talking) (?:to|with)) (?:an? )?(?:real person|(?:real )?human(?: being)?|bot|robot|ai|automated (?:assistant|system)|person|machine)\??$/.test(normalize(text));
}

function conversationRequest(text: string) {
  if (identityQuestion(text)) return 'identity';
  const question = normalize(text).replace(/[,?!]/g, ' ').replace(/\s+/g,' ').trim()
    .replace(/^please /, '').replace(/ please$/, '');
  if (/^(?:(?:could|would|can) you )?(?:repeat|repeat (?:that|it|the (?:amount|total|quote|price))|say (?:it|that) again|read (?:it|that) back)$/.test(question) ||
      /^(?:what did (?:you hear|i say)|what(?:'s| is) (?:my|the) (?:amount|total|price|quote)|how much|pardon|come again)$/.test(question))
    return 'repeat';
  if (/^(?:help|how does (?:it|this) work|what (?:do you need|should i say|happens next))$/.test(question)) return 'help';
  if (/^(?:which|what) (?:repair|job|unit)(?: is (?:it|this|that)(?: for)?)?$/.test(question)) return 'repair';
  if (/^(?:can i (?:start|begin)(?: work)?|is (?:it|that|this|the quote) approved|has the owner approved(?: it)?)$/.test(question)) return 'status';
  if (/^(?:stop|cancel|cancel (?:it|that|the quote)|withdraw (?:it|the quote)|never mind|nevermind|start over|forget it)$/.test(question)) return 'cancel';
  if (/\b(?:human|someone|operator|representative|real person|speak to (?:the )?owner|talk to (?:the )?owner)\b/.test(question)) return 'handoff';
}

function clarify(s: State, text: string) {
  if (/^(?:no|nope|wrong|incorrect|(?:no,? )?(?:that's|that is) (?:not right|not correct|wrong|incorrect))$/.test(normalize(text)))
    return "Okay, I won't use that amount. What's the corrected total?";
  if (/\b(?:hourly|parts only|labor only|per hour|plus|extra)\b/i.test(text))
    return 'I need one complete price, including parts and labor. What will the owner pay in total?';
  if (/\b(?:between|or|range|about|around|maybe|approximately)\b/i.test(text))
    return "I can't send an estimate or range for approval. What's the exact total?";
  if (s.events.at(-2)?.type === 'reply' && s.events.at(-2)?.amountCents === null)
    return "Say just the amount, like two hundred dollars. If you're unsure, you can call back later.";
  return 'Please repeat just the final total in dollars, including parts and labor.';
}

export function interrupt(s: State, discardUnchecked = false) {
  if (s.status === 'approved' || s.status === 'declined') return;
  if (discardUnchecked && s.amountCents) {
    // A newer utterance was lost before validation. Reading the old price
    // again could turn assent to the missing correction into a stale approval.
    s.amountCents = null;
    s.status = 'collecting';
    s.version++;
  } else if (s.status === 'pending') {
    s.status = 'confirming';
    s.version++;
  }
  record(s, 'system', 'interrupt', 'Contractor interrupted the agent.');
}
export function turn(s: State, text: string, isTotal = true) {
  if (s.status === 'approved' || s.status === 'declined') throw new Fault('This decision is final.', 409);
  if (!text.trim() || text.length > 500) throw new Fault('Use 1 to 500 characters.');
  record(s, 'contractor', 'speech', text.trim());
  const reply = (msg: string) => record(s, 'agent', 'reply', msg);
  const request = conversationRequest(text);
  const previous = s.amountCents;
  if (request === 'cancel' || request === 'handoff') {
    s.status = 'collecting';
    s.amountCents = null;
    return reply(request === 'cancel'
      ? 'The quote is cleared. Nothing is waiting for approval. You can hang up or give a new total.'
      : "I can't transfer this call. I've cleared the quote. Please contact your property manager directly.");
  }
  if(previous&&s.status==='confirming'&&/^(?:h+m+|um+|uh+|sorry\?|pardon(?: me)?\??|come again\??|okay|ok)$/.test(normalize(text)))
    return reply('Is '+price(previous)+' the full total? Please say yes or no.');
  if (request) {
    const context = {
      identity: 'I’m FixLoop’s automated assistant. ',
      repeat: '',
      help: 'Give me one total for parts and labor. The owner decides after you confirm. ',
      repair: 'This is for the kitchen sink leak in Unit 4B. ',
      status: 'Please wait for owner approval before starting work. '
    }[request];
    if (!previous) return reply(context + 'What is the total in dollars?');
    if (s.status === 'pending') return reply(context + price(previous) + ' is waiting for owner review.');
    return reply(context + 'I heard ' + price(previous) + ' total. Is that correct?');
  }

  const { amount, confirmation } = parse(text);
  if (isTotal && confirmation && previous && (!amount || amount === previous) && s.status !== 'collecting') {
    if (s.status !== 'pending') {
      s.status = 'pending';
      record(s, 'system', 'confirmed', price(previous) + ' confirmed. Ready for owner review.');
    }
    return reply('Thanks. The owner can now review ' + price(previous) + '. Please wait for approval before starting work.');
  }
  // An old confirmation must never roll a correction back, even after a retry.
  if (confirmation && amount && amount !== previous &&
      s.events.some(e => (e.type === 'quoted' || e.type === 'corrected') && e.amountCents === amount)) {
    if (!previous) return reply('That earlier quote was withdrawn. Please state the complete total again.');
    if (s.status === 'pending') s.version++;
    s.status = 'confirming';
    return reply('The latest quote is ' + price(previous) + '. Is that the correct total?');
  }
  const heard=normalize(text);
  if(!amount&&previous&&s.status==='pending'&&/^(?:(?:okay|ok|great|perfect)[, ]*)?(?:thanks|thank you|okay|ok|got it|great|perfect)$/.test(heard))
    return reply(price(previous)+' is waiting for owner review.');
  // Unclear is not the same as changed. Name the amount again, unconfirmed.
  const missed=/^(?:sorry,? )?(?:what|what was that|what did you say|i (?:didn't|couldn't|can't) (?:hear|catch|get)(?: (?:you|that|it))?)\??$/.test(heard);
  if(!confirmation&&isTotal&&previous&&s.status!=='collecting'&&
     (missed||(!amount&&tentativeAssent(text))||!changesPrice(text,price(previous)))){
    if(s.status==='pending'){s.status='confirming';s.version++;}
    return reply('Is '+price(previous)+' correct, yes or no?');
  }
  if (!amount || !isTotal) {
    const message = clarify(s, text);
    s.status = 'collecting';
    s.amountCents = null;
    return reply(message);
  }
  // Restating a price without confirmation pauses any outstanding review.
  if (s.status === 'pending' && amount === previous) s.version++;
  if (previous !== amount) {
    s.amountCents = amount;
    s.version++;
    record(s, 'system', previous ? 'corrected' : 'quoted', previous ?
      'Quote corrected from ' + price(previous) + ' to ' + price(amount) + '.' : 'Quote captured at ' + price(amount) + '.');
  }
  s.status = 'confirming';
  reply((previous && previous !== amount ? 'Updated to ' : 'I heard ') + price(amount) + ' total. Is that correct?');
}

export function decide(s: State, version: number, decision: string) {
  if (decision !== 'approve' && decision !== 'decline') throw new Fault('Invalid decision.');
  if (s.status !== 'pending' || version !== s.version || !s.amountCents)
    throw new Fault('The quote changed or is no longer awaiting approval.', 409);
  s.status = decision === 'approve' ? 'approved' : 'declined';
  record(s, 'owner', s.status, 'Owner ' + s.status + ' ' + price(s.amountCents) + '.');
}
