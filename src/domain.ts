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

export const greeting = "Hi, this is FixLoop's automated demo. For the kitchen sink leak in Unit 4B, what's your total in dollars?";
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
function price(cents: number) {
  return '$' + (cents / 100).toFixed(cents % 100 ? 2 : 0);
}

const small = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const tens = 'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const words = new RegExp('\\b(?:' + [...small, ...tens.slice(2), 'hundred', 'thousand'].join('|') + ')\\b', 'g');
function spoken(input: string) {
  const parts = input.split(/[ -]+/).filter(w => w !== 'and');
  let dollars = 0;
  if (parts[1] === 'hundred') {
    const hundreds = small.indexOf(parts.shift()!);
    if (hundreds < 1 || hundreds > 9) return null;
    dollars = hundreds * 100;
    parts.shift();
  }
  if (parts.length && tens.indexOf(parts[0]!) >= 2) {
    dollars += tens.indexOf(parts.shift()!) * 10;
    if (parts.length && small.indexOf(parts[0]!) > 9) return null;
  }
  if (parts.length) {
    const n = small.indexOf(parts.shift()!);
    if (n < 0) return null;
    dollars += n;
  }
  return parts.length || !dollars ? null : dollars * 100;
}

// Speech recognition can merge a price and its explicit correction into one final turn.
// Validate both sides independently. Never use a "last number wins" rule.
export function parse(raw: string) {
  const parts = raw.split(/(?:[,!.]\s*|\s+)(?:actually|sorry|correction|i meant)\b[,!]?\s+/i);
  if (parts.length === 2) {
    const before = singleTotal(parts[0]!);
    const after = singleTotal(parts[1]!);
    if (before.amount && after.amount && !before.confirmation && !after.confirmation)
      return after;
  }
  return singleTotal(raw);
}

// Only one unambiguous USD total is eligible. Never infer an amount from a model response.
function singleTotal(raw: string) {
  const text = raw.toLowerCase().trim().replace(/[.!]+$/, '').trim();
  const numeric = [...text.matchAll(/\$?\s*\d+(?:\.\d{1,2})?/g)];
  const spelled = [...text.matchAll(words)];
  let amount: number | null = null;
  let phrase = text;
  if (!/[?%€£]|\b(?:minus|negative|cents?|maybe|about|around|approximately|per|hourly|between|plus|taxes extra|not sure)\b/.test(text)) {
    if (numeric.length === 1 && !spelled.length) {
      const value = numeric[0]![0].trim();
      const [whole, fraction = ''] = value.replace(/[$\s]/g, '').split('.');
      const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
      if (cents > 0 && cents <= 999999) amount = cents;
      phrase = text.replace(value, '#');
    } else if (!numeric.length && spelled.length) {
      const last = spelled.at(-1)!;
      const value = text.slice(spelled[0]!.index, last.index! + last[0].length);
      amount = spoken(value);
      phrase = text.replace(value, '#');
    }
  }
  phrase = phrase.replace(/[,!]/g, ' ').replace(/\s+(?:us )?(?:dollars?|bucks|usd)\b/g, '').replace(/\s+/g, ' ').trim();
  const confirmation = /^(?:(?:yes|yeah|yep)(?: (?:that's |that is )?(?:right|correct))?|(?:that's |that is )?(?:right|correct)|(?:(?:yes )?i )?confirm(?:ed)?(?: (?:the )?(?:total|quote)(?: is| of)?)?)(?: #)?$/.test(phrase);
  const total = /^(?:(?:actually|no|sorry|wait|correction|sorry actually|no actually) )?(?:(?:make (?:that|it)|(?:the |my )?(?:final |new |corrected )?(?:quote|total|price|cost|estimate)(?: is| comes to| will be| would be| should be| of)?|it(?:'s| is| will be| would be)|that(?:'s| is)|i meant|change (?:it|that) to|i can do (?:it|that) for) )?#(?: total| all in| including (?:parts and labor|labor and parts|tax)| for (?:the )?(?:repair|job))?$/;
  if (!confirmation && !total.test(phrase)) amount = null;
  return { amount, confirmation, phrase };
}

export function interrupt(s: State) {
  if (s.status === 'approved' || s.status === 'declined') return;
  if (s.status === 'pending') {
    s.status = 'confirming';
    s.version++;
  }
  record(s, 'system', 'interrupt', 'Contractor interrupted the agent.');
}
export function turn(s: State, text: string, isTotal = true) {
  if (s.status === 'approved' || s.status === 'declined') throw new Fault('This decision is final.', 409);
  if (!text.trim() || text.length > 500) throw new Fault('Use 1 to 500 characters.');
  const { amount, confirmation, phrase } = parse(text);
  record(s, 'contractor', 'speech', text.trim());
  const reply = (msg: string) => record(s, 'agent', 'reply', msg);
  const matches = s.amountCents && (amount === s.amountCents || (!phrase.includes('#') && amount === null));
  if (confirmation && matches && s.status !== 'collecting') {
    if (s.status !== 'pending') {
      s.status = 'pending';
      record(s, 'system', 'confirmed', price(s.amountCents!) + ' confirmed. Sent for owner review.');
    }
    return reply('Thanks. The owner can now review ' + price(s.amountCents!) + '. Please wait for approval before starting work.');
  }
  // New speech invalidates any outstanding authorization, even if the new total is unclear.
  if (s.status === 'pending' && amount === s.amountCents) s.version++;
  if (!amount || !isTotal) {
    s.status = 'collecting';
    s.amountCents = null;
    return reply('Please repeat just the final total in dollars, including parts and labor.');
  }
  const previous = s.amountCents;
  if (previous !== amount) {
    s.amountCents = amount;
    s.version++;
    record(s, 'system', previous ? 'corrected' : 'quoted', previous ?
      'Quote corrected from ' + price(previous) + ' to ' + price(amount) + '.' : 'Quote captured at ' + price(amount) + '.');
  }
  s.status = 'confirming';
  reply('I heard ' + price(amount) + ' total. Is that correct?');
}

export function decide(s: State, version: number, decision: string) {
  if (decision !== 'approve' && decision !== 'decline') throw new Fault('Invalid decision.');
  if (s.status !== 'pending' || version !== s.version || !s.amountCents)
    throw new Fault('The quote changed or is no longer awaiting approval.', 409);
  s.status = decision === 'approve' ? 'approved' : 'declined';
  record(s, 'owner', s.status, 'Owner ' + s.status + ' ' + price(s.amountCents) + '.');
}
