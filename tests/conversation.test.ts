import test from 'node:test';
import assert from 'node:assert/strict';
import {decide, initial, interrupt, parse, turn} from '../src/domain.js';

function call(...lines: string[]) {
  const state = initial('call');
  for (const line of lines) turn(state, line);
  return state;
}

test('natural corrections, readback and changes of mind require a fresh confirmation', () => {
  for (const [text, cents] of [
    ["Sorry, it's $280 with parts and labor included.", 28000],
    ["It'll be $280 all in.", 28000],
    ['The total is $1,200.', 120000],
    ['One thousand two hundred and twenty-five dollars and sixty cents.', 122560],
    ['No, I said $1,205.05.', 120505],
    ['Two hundred and eighty dollars and five cents', 28005],
    ['That’ll be $9,999.99 including tax.', 999999],
    ['One hundred dollars, actually $280 including parts and labour.', 28000],
    ['Sorry, I meant $280.', 28000],
    ['The total is $280, including parts and labor.', 28000],
    ['Yes, I confirm $280.', 28000],
  ] as const) {
    const state = call('$180', text);
    assert.equal(state.status, 'confirming', text);
    assert.equal(state.amountCents, cents, text);
    assert.equal(state.version, 2, text);
    assert.throws(() => decide(state, 2, 'approve'));
    turn(state, 'That’s correct.');
    assert.equal(state.status, 'pending', text);
    assert.throws(() => decide(state, 1, 'approve'));
    decide(state, 2, 'approve');
  }
});

test('repeats, help, and repair details stay scoped to the current quote without confirming', () => {
  const state = call('Can you repeat that?');
  assert.equal(state.status, 'collecting');
  turn(state,'$180');
  for (const text of ['Can you repeat the amount?', 'Could you say that again please?', 'What did you hear?', 'Help!', 'Which unit is this for?']) {
    turn(state, text);
    assert.equal(state.version, 1, text);
    assert.equal(state.status, 'confirming', text);
    assert.match(state.events.at(-1)!.text, /\$180/, text);
    assert.throws(() => decide(state, 1, 'approve'));
  }
  assert.match(state.events.at(-1)!.text, /Unit 4B/);
  turn(state, 'yes');
  turn(state, 'Can I start work?');
  assert.equal(state.status, 'pending');
  assert.match(state.events.at(-1)!.text, /wait for owner approval/i);
  turn(state, 'Repeat that.');
  assert.equal(state.status, 'pending');
  assert.equal(state.events.filter(e => e.type === 'confirmed').length, 1);
});

test('withdrawal, handoff and uncertain speech revoke approval even after a confirmation', () => {
  for (const [text, expected] of [
    ['Cancel the quote.', /cleared/], ['Can I speak to a human?', /property manager/],
    ["No, that's not right.", /corrected total/], ['Between $180 and $280.', /exact total/],
    ['$180 plus parts', /complete price/], ['No, I said two eighty.', /final total/],
    ['Can you repeat that and change it to $250?', /final total/],
  ] as const) {
    const state = call('$180', 'yes', text);
    assert.equal(state.amountCents, null, text);
    assert.match(state.events.at(-1)!.text, expected);
    turn(state,'yes');
    assert.equal(state.status,'collecting');
    assert.throws(() => decide(state, 1, 'approve'));
    turn(state,'$180');
    turn(state,'yes');
    assert.throws(() => decide(state, 1, 'approve'));
  }
});

test('stale confirmation after a correction can neither restore nor approve the old price', () => {
  const state = call('$180', 'yes');
  interrupt(state);
  turn(state, 'Make that $280');
  turn(state, 'yes');
  const pendingVersion = state.version;
  turn(state, 'Yes, I confirm $180.');
  assert.equal(state.amountCents, 28000);
  assert.equal(state.status, 'confirming');
  assert.match(state.events.at(-1)!.text, /\$280/);
  turn(state, 'Yes, it’s $280.');
  assert.throws(() => decide(state, pendingVersion, 'approve'));
  decide(state, state.version, 'decline');
});

test('malformed totals, partial confirmations and ambiguous numbers stay out of review', () => {
  for (const text of [
    'Yes, I confirm the quote is', 'Yes, I confirm $0', 'Yes, dollars', 'yes #', 'yes?',
    '$1,20', '$10,000', '$20,050.11', '$1.2.0', '$1,20,0', '$1,200.555', '1 200',
    '$280 plus $40 shipping', '50 cents', 'two eighty', 'one and two', 'seventy zero',
    'two hundred and', 'one hundred or forty', '280 dollars and 100 cents',
    'five hundred euros', 'one hundred to three hundred', '$180, $280', 'I said $180, or $280.',
    '$180, sorry $220, actually $240', 'about $100', '$100 an hour', '100 dollars for parts',
    'Please approve $180', 'I need $180 and permission to start.',
  ]) {
    const parsed = parse(text);
    assert.equal(parsed.amount, null, text);
    assert.equal(parsed.confirmation, false, text);
    const state = call('$180', text, 'yes');
    assert.equal(state.status, 'collecting', text);
    assert.throws(() => decide(state, state.version, 'approve'));
  }
});

test('a rejected classification cannot authorize a matching confirmation', () => {
  const state = call('$180');
  turn(state, 'Yes, $180.', false);
  assert.equal(state.status, 'collecting');
  assert.equal(state.amountCents, null);
  assert.throws(() => decide(state, 1, 'approve'));
});
