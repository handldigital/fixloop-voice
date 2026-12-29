import type { State } from './domain.js';

// The model may select a supported scope, never a price, action or free-form message.
const scopes = {
  PARTS_LABOR: { evidence: /\b(?:parts and labo[u]?r|labo[u]?r and parts)\b/i,
    description: 'The contractor included parts and labor.' },
  TAX: { evidence: /\b(?:including tax|tax included)\b/i,
    description: 'The contractor included tax.' },
  ALL_IN: { evidence: /\ball[ -]in\b/i, description: 'The contractor described the price as all-inclusive.' }
};
export type SummaryModel = (quote:string) => Promise<string>;
export function supportedScope(quote:string, label:string) {
  if (!Object.hasOwn(scopes, label) || /\b(?:not|no|extra|excluding|except|without|actually|sorry|correction|meant)\b/i.test(quote.replace(/^(?:actually|sorry|correction|i meant)[ ,]+/i,''))) return null;
  const scope = scopes[label as keyof typeof scopes];
  return scope.evidence.test(quote) ? scope.description : null;
}
const money = (cents:number) => '$' + (cents/100).toFixed(cents%100 ? 2 : 0);
export function summarize(state:State, context:string|null) {
  const first = state.events.find(e=>e.type==='quoted')?.amountCents;
  const amount = state.amountCents;
  const change = amount && first && amount!==first
    ? 'Revised from ' + money(first) + ' to ' + money(amount) + '. '
    : amount ? 'Quote of ' + money(amount) + '. ' : '';
  const status = {
    collecting:'No firm total. A new quote is needed.',
    confirming:'Waiting for contractor confirmation.',
    pending:'Confirmed by the contractor. Awaiting your decision.',
    approved:'Approved by the owner.',
    declined:'Declined by the owner.'
  }[state.status];
  const evidence = ['pending','approved','declined'].includes(state.status) ? context : null;
  return {text:change + (evidence ? evidence + ' ' : '') + status, source:evidence ? 'model' : 'facts'};
}
