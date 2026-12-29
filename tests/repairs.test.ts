import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { Service } from '../src/service.js';
import { ownerRoutes, passwordHash } from '../src/owner.js';
import { Repairs } from '../src/repairs.js';

const testDestination = '+91' + '6'.repeat(10);
const lines = ['My kitchen sink is leaking', 'Contained drip', 'Yes, request a quote'];
const owner = 'owner';
function latest(r: Repairs) {
  return r.list(owner).cases[0]!;
}
function version(r: Repairs) {
  const { id, revision } = latest(r);
  return { id, revision };
}
function create(t: TestContext) {
  const store = new Store(':memory:', owner);
  t.after(() => store.close());
  return store;
}
function clock(t: TestContext) {
  let now = Date.parse('2027-01-07T18:00:00Z');
  t.mock.method(Date, 'now', () => now);
  return (ms = 31000) => {
    now += ms;
  };
}
// Local test double. No SDK client or transport is created.
function provider(r: Repairs) {
  const calls: { to: string; ticket: string; sid: string }[] = [];
  r.enable(testDestination, async (to, ticket) => {
    const sid = 'CA' + randomBytes(16).toString('hex');
    calls.push({ to, ticket, sid });
    return sid;
  });
  async function request() {
    const result = await r.action(owner, { ...version(r), action: 'callback', consent: true });
    assert.ok('pin' in result && typeof result.pin === 'string');
    assert.match(result.pin, /^[0-9]{6}$/);
    const call = calls.at(-1)!;
    assert.equal(call.to, testDestination);
    assert.equal(latest(r).calling, true);
    return { ...call, pin: result.pin };
  }
  return { request, calls };
}

test('seven simulated callbacks require fresh consent, role-specific readbacks and tenant verification', async (t) => {
  const advance = clock(t);
  const r = create(t).repairs;
  const { request, calls } = provider(r);
  await r.action(owner, { action: 'start' });
  const plan = [
    { role: 'tenant', prompt: /What repair/, turns: lines },
    { role: 'plumber', prompt: /parts and labor/, turns: ['$180', null, 'Actually, make that $280', 'Yes, I confirm $280'] },
    { role: 'owner', prompt: /confirmed \$280/, turns: ['Approve', null, 'Yes', 'Approve', 'Yes, confirm'] },
    { role: 'schedule', prompt: /approved \$280/, turns: ['Morning or afternoon', 'Tomorrow morning'] },
    { role: 'booking', prompt: /9 to 11 AM/, turns: [null, 'Yes', 'Please repeat that', 'Yes, book it'] },
    { role: 'work', prompt: /approved \$280/, turns: ['Yes', 'Repair completed'] },
    { role: 'update', prompt: /leak is fixed/, turns: ['Got it', 'The leak is fixed'] },
  ];
  for (const [i, { role, prompt, turns }] of plan.entries()) {
    assert.equal(latest(r).state.role, role);
    await assert.rejects(r.action(owner, { ...version(r), action: 'callback', consent: false }), { status: 403 });
    assert.equal(calls.length, i);
    const { ticket, sid, pin } = await request();
    assert.equal(calls.length, i + 1);
    assert.throws(() => r.connect(ticket, sid), { status: 403 });
    assert.throws(() => r.verify(ticket, 'CA' + 'e'.repeat(32), pin), { status: 403 });
    const greeting = r.verify(ticket, sid, pin);
    assert.match(greeting, prompt);
    if (['tenant', 'booking', 'update'].includes(role)) assert.doesNotMatch(greeting, /\$|280/);
    assert.throws(() => r.verify(ticket, sid, pin), { status: 403 });
    await assert.rejects(r.hear(ticket, 'yes'), { status: 403 });
    r.connect(ticket, sid);
    assert.throws(() => r.connect(ticket, sid), { status: 403 });
    await assert.rejects(r.action(owner, { ...version(r), action: 'turn', text: 'yes' }), { status: 409 });
    for (const [j, text] of turns.entries()) {
      const result = await r.hear(ticket, text);
      assert.equal(result.done, j === turns.length - 1, role + ': ' + text);
      assert.ok(result.reply);
    }
    const snapshot = latest(r);
    assert.equal(snapshot.calling, false);
    await assert.rejects(r.hear(ticket, 'yes'), { status: 403 });
    r.end(ticket, sid);
    assert.deepEqual(latest(r), snapshot);
    advance();
  }
  const { state, events } = latest(r);
  assert.equal(state.status, 'complete');
  assert.equal(state.outcome, 'resolved');
  assert.equal(state.decisionCents, 28000);
  assert.equal(state.proposedSlot, 'Friday, January 8, 2027, 9 to 11 AM Central time');
  assert.equal(state.bookedSlot, state.proposedSlot);
  assert.equal(state.workReported, true);
  assert.equal(state.tenantConfirmed, true);
  assert.equal(state.quote.amountCents, 28000);
  assert.equal(state.quote.status, 'approved');
  assert.deepEqual([...new Set(events.map((e) => e.role))], plan.map((leg) => leg.role));
  assert.equal(new Set(calls.map((c) => c.ticket)).size, plan.length);
  await assert.rejects(request(), { status: 409 });
  assert.equal(calls.length, plan.length);
});

test('a contradictory consent, changed price, dangerous symptom or unresolved repair cannot close a case', async (t) => {
  const r = create(t).repairs;
  const { calls } = provider(r);
  const approved = [...lines, '$180', 'No, $280', 'Yes, confirm', 'Approve', 'Yes'];
  const offered = [...approved, 'Tomorrow afternoon'];
  const booked = [...offered, 'Yes, book it'];
  const reported = [...booked, 'Repair completed'];
  const cases = [
    { script: lines.slice(0, 2), reply: "Yes, but don't share it", role: 'tenant' },
    { script: approved, reply: 'Tomorrow morning but the total is now $500', role: 'schedule' },
    { script: offered, reply: "Yes, actually no, I can't do that time", role: 'booking' },
    { script: offered, reply: 'Yes, tomorrow morning works', role: 'booking' },
    { script: booked, reply: 'Repair completed but there are sparks at the outlet', role: 'work' },
    { script: reported, reply: 'Yes, it is fixed but still leaking', role: 'update' },
  ];
  for (const { script, reply, role } of cases) {
    await r.action(owner, { action: 'start' });
    for (const text of script) await r.action(owner, { ...version(r), action: 'turn', text });
    assert.equal(latest(r).state.role, role);
    const before = version(r);
    await r.action(owner, { ...before, action: 'turn', text: reply });
    const { state } = latest(r);
    assert.equal(state.status, 'escalated', reply);
    assert.equal(state.tenantConfirmed, false);
    if (role === 'tenant') assert.equal(state.permission, false);
    else {
      assert.equal(state.quote.status, 'approved');
      assert.equal(state.decisionCents, 28000);
    }
    if (role === 'booking') assert.equal(state.bookedSlot, null);
    if (role === 'work') {
      assert.equal(state.outcome, 'Possible hazard');
      assert.equal(state.workReported, false);
    }
    await assert.rejects(r.action(owner, { ...before, action: 'turn', text: 'Yes' }), { status: 409 });
    await assert.rejects(r.action(owner, { ...version(r), action: 'callback', consent: true }), { status: 409 });
  }
  assert.equal(calls.length, 0);
});

test('per-call consent and tenant consent to share a repair are separate checks', async (t) => {
  const r = create(t).repairs;
  await r.action(owner, { action: 'start' });
  const first = version(r);
  await assert.rejects(r.action(owner, { ...first, action: 'callback', consent: true }), { status: 403 });
  const { calls } = provider(r);
  await assert.rejects(r.action(owner, { ...first, action: 'callback' }), { status: 403 });
  await assert.rejects(r.action('elsewhere', { ...first, action: 'callback', consent: true }), {
    status: 404,
  });
  assert.deepEqual(r.list('elsewhere').cases, []);
  for (const text of [...lines.slice(0, 2), 'No thanks'])
    await r.action(owner, { ...version(r), action: 'turn', text });
  assert.equal(latest(r).state.permission, false);
  assert.equal(latest(r).state.status, 'escalated');
  await assert.rejects(r.action(owner, { ...version(r), action: 'callback', consent: true }), {
    status: 409,
  });
  assert.equal(calls.length, 0);
});

test('the rehearsal directory and resolved history stay scoped to the authorized vendor and operator', async (t) => {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const r = new Repairs(database);
  const { calls } = provider(r);
  async function turns(...script: string[]) {
    for (const text of script) await r.action(owner, { ...version(r), action: 'turn', text });
  }
  await r.action(owner, { action: 'start' });
  assert.equal(latest(r).context.vendor, null);
  await turns(...lines);
  assert.ok(latest(r).context.vendor);
  await turns('$280', 'Yes', 'Approve', 'Yes', 'Tomorrow morning', 'Yes, book it', 'Repair completed');
  assert.equal(latest(r).context.priorResolved, 0);
  await turns('The leak is fixed');
  await r.action(owner, { action: 'start' });
  assert.equal(latest(r).context.priorResolved, 1);
  await r.action('another', { action: 'start' });
  assert.equal(r.list('another').cases[0]!.context.priorResolved, 0);
  await turns(...lines, '$280', 'Yes', 'Approve', 'Yes');
  assert.equal(latest(r).state.role, 'schedule');
  database.exec('UPDATE repair_directory SET authorized=0');
  assert.equal(latest(r).context.vendor, null);
  await assert.rejects(r.action(owner, { ...version(r), action: 'callback', consent: true }), { status: 409 });
  assert.equal(calls.length, 0);
  await r.action(owner, { action: 'start' });
  await turns(...lines);
  assert.equal(latest(r).state.status, 'escalated');
  assert.equal(latest(r).state.outcome, 'No authorized plumber');
});

test('revision conflicts, declined outcome and acknowledgment survive database reopen', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'repair-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'state.sqlite');
  const db = new Store(path, owner);
  const r = db.repairs;
  try {
    await r.action(owner, { action: 'start' });
    for (const text of [...lines, '$280', 'Yes', 'Approve']) {
      const before = version(r);
      await r.action(owner, { ...before, action: 'turn', text });
      await assert.rejects(r.action(owner, { ...before, action: 'turn', text: 'yes' }), { status: 409 });
    }
    await r.action(owner, { ...version(r), action: 'turn', text: 'Decline' });
    assert.equal(latest(r).state.quote.status, 'pending');
    await r.action(owner, { ...version(r), action: 'turn', text: 'Yes, confirm' });
    assert.equal(latest(r).state.outcome, 'declined');
  } finally {
    db.close();
  }
  const reopened = new Store(path, owner);
  try {
    const restored = reopened.repairs;
    assert.equal(latest(restored).state.role, 'update');
    assert.equal(latest(restored).state.quote.status, 'declined');
    assert.equal(latest(restored).state.quote.amountCents, 28000);
    assert.equal(latest(restored).state.outcome, 'declined');
    await restored.action(owner, { ...version(restored), action: 'turn', text: 'Understood' });
    assert.equal(latest(restored).state.status, 'complete');
  } finally {
    reopened.close();
  }
});

test('an expired callback and a rejected code both close the leg and bound retry attempts', async (t) => {
  const advance = clock(t);
  const r = create(t).repairs;
  await r.action(owner, { action: 'start' });
  const { request, calls } = provider(r);
  const first = await request();
  assert.throws(() => r.verify(first.ticket, first.sid, '000000'), { status: 403 });
  assert.throws(() => r.verify(first.ticket, first.sid, first.pin), { status: 403 });
  assert.equal(latest(r).calling, false);
  await assert.rejects(request(), { status: 429 });
  advance();
  const second = await request();
  advance(91000);
  assert.throws(() => r.verify(second.ticket, second.sid, second.pin), { status: 403 });
  assert.equal(latest(r).state.status, 'escalated');
  assert.equal(latest(r).calling, false);
  assert.equal(calls.length, 2);
});

test('a delayed classifier cannot restore a closed callback or advance the workflow', async (t) => {
  const r = create(t).repairs;
  await r.action(owner, { action: 'start' });
  for (const text of lines) await r.action(owner, { ...version(r), action: 'turn', text });
  const { ticket, pin, sid } = await provider(r).request();
  r.verify(ticket, sid, pin);
  r.connect(ticket, sid);
  let finish!: (ok: boolean) => void;
  r.classify = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const future = r.hear(ticket, '$280');
  r.end(ticket, sid);
  const closed = latest(r);
  finish(true);
  await assert.rejects(future, { status: 403 });
  assert.equal(closed.calling, false);
  assert.equal(closed.state.quote.amountCents, null);
  assert.deepEqual(latest(r), closed);
});

test('owner endpoint requires auth and CSRF, conceals provider identifiers and shows PIN only once', async (t) => {
  const db = create(t);
  const r = db.repairs;
  const { calls } = provider(r);
  const password = randomBytes(24).toString('hex');
  const server = createServer(
    ownerRoutes(new Service(db), { username: owner, hash: await passwordHash(password) })
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const host = 'http://127.0.0.1:' + address.port;
  let cookie = '',
    csrf = '';
  function api(data?: object, path = 'repairs', origin = host) {
    return fetch(host + '/api/owner/' + path, {
      method: data ? 'POST' : 'GET',
      headers: { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: data ? JSON.stringify(data) : undefined,
    });
  }
  assert.equal((await api()).status, 401);
  const login = await api({ username: owner, password }, 'login');
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  assert.equal((await api({ action: 'start' })).status, 403);
  csrf = ((await login.json()) as { csrf: string }).csrf;
  assert.equal((await api({ action: 'start' }, 'repairs', 'https://wrong.invalid')).status, 403);
  assert.equal((await api({ action: 'start' })).status, 200);
  const consent = { ...version(r), action: 'callback', consent: true };
  const res = await api(consent);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const reply = await res.text();
  const { pin } = JSON.parse(reply);
  assert.match(pin, /^[0-9]{6}$/);
  const view = await (await api()).text();
  const { ticket, sid } = calls[0]!;
  for (const exposed of [ticket, sid, testDestination, password, csrf, 'ownerToken']) {
    assert.ok(!view.includes(exposed) && !reply.includes(exposed));
  }
  assert.ok(!view.includes('"pin"') && !view.includes(JSON.stringify(pin)));
  assert.equal((await api({}, 'logout')).status, 200);
  assert.equal((await api()).status, 401);
});
