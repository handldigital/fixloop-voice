import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { Supervision } from '../src/supervision.js';

const owner = 'sam';
const audio = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';
const denied = {status: 403};
const conflict = {status: 409};
async function setup(t: TestContext) {
  let now = Date.now();
  const db = new Store(':memory:', owner);
  t.after(() => db.close());
  const { repairs } = db;
  await repairs.action(owner, { action: 'start' });
  const current = () => repairs.list(owner).cases[0]!;
  const { id } = current();
  const turn = (text: string) => repairs.action(owner, { action: 'turn', id, text, revision: current().revision });
  const service = new Supervision(repairs, () => now);
  const create = {action: 'create', id, consent: true, offer: audio};
  async function open() {
    const host = await service.owner(owner, create);
    assert.ok('invite' in host && host.invite);
    const { room, invite } = host;
    const entry = {action: 'join', invite, consent: true};
    const viewer = await service.guest(entry);
    assert.ok('token' in viewer);
    const { token } = viewer;
    const guest = (action: string, text?: string) =>
      service.guest({action, token, text, revision: current().revision});
    const operator = (action: string) => service.owner(owner, {action, room, revision: current().revision});
    await service.guest({action: 'answer', token, answer: audio});
    return {room, entry, token, guest, operator};
  }
  return {service, repairs, id, current, create, turn, open, advance: (ms: number) => { now += ms; }};
}

test('supervision requires affirmative consent, one-time invitation, single audio peer and owner isolation', async t => {
  const {service, create, id} = await setup(t);
  await assert.rejects(service.owner(owner, {...create, consent: false}), {status: 400});
  await assert.rejects(service.owner(owner, {...create, offer: audio + 'm=video 9\r\n'}), {status: 400});
  const host = await service.owner(owner, create);
  assert.ok('invite' in host && host.invite);
  await assert.rejects(service.owner(owner, create), conflict);
  await assert.rejects(service.owner('other', {action:'poll', room: host.room}), denied);
  assert.equal(service.active(owner, id), true);
  assert.equal(service.active('other', id), false);
  await assert.rejects(service.guest({action: 'join'}), denied);
  await assert.rejects(service.guest({action: 'join', invite: host.invite}), denied);
  const entry = {action: 'join', invite: host.invite, consent: true};
  const viewer = await service.guest(entry);
  assert.ok('token' in viewer);
  assert.equal('room' in viewer, false);
  assert.equal('id' in viewer, false);
  await assert.rejects(service.guest(entry), denied);
  await assert.rejects(service.guest({action: 'poll', token: host.invite}), denied);
  await assert.rejects(service.guest({action: 'turn', token: viewer.token, text:'yes', revision:0}), conflict);
  await assert.rejects(service.guest({action: 'takeover', token: viewer.token}), {status:400});
  await assert.rejects(service.owner(owner, {action: 'takeover', room: host.room, revision:0}), conflict);
  await service.guest({action: 'answer', token: viewer.token, answer: audio});
  await assert.rejects(service.guest({action:'answer', token:viewer.token, answer: audio}), {status:400});
  service.closeAll(owner);
  await assert.rejects(service.guest({action: 'poll', token: viewer.token}), denied);
});

test('human takeover pauses guest turns, rejects stale readbacks and requires explicit resume', async t => {
  const {open, service, current, id, turn} = await setup(t);
  for (const text of ['My kitchen sink is leaking', 'Contained drip', 'Yes, request a quote']) await turn(text);
  const {guest, operator, token} = await open();
  await guest('turn', 'The total is $180.');
  const revision = current().revision;
  await operator('takeover');
  assert.equal(service.human(owner, id), true);
  await assert.rejects(guest('turn', 'Yes.'), conflict);
  await operator('resume');
  assert.equal(service.human(owner, id), false);
  await assert.rejects(service.guest({action:'turn', token, revision, text:'Yes.'}), conflict);
  await guest('turn', 'Yes.');
  assert.equal(current().state.role, 'plumber');
  await guest('turn', 'Actually, make that $280.');
  const result = await guest('turn', 'Yes, I confirm $280.');
  assert.ok(result.done && 'events' in result);
  assert.equal(current().state.role, 'owner');
  assert.equal(current().state.quote.amountCents, 28000);
  assert.ok(!result.events.some(event => event.text === current().events.at(-1)?.text));
  await assert.rejects(guest('turn', 'Approve.'), denied);
  await assert.rejects(open(), denied);
});

test('delayed model result cannot advance after a takeover, resume or participant departure', async t => {
  const {open, repairs, current} = await setup(t);
  for (const action of ['takeover', 'end']) {
    let resolve!: (intent: string) => void;
    repairs.intent = () => new Promise(r => {resolve = r;});
    const {guest, operator} = await open();
    const pending = guest('turn', 'My kitchen sink is leaking');
    await assert.rejects(guest('turn', 'My kitchen sink is leaking'), conflict);
    if (action === 'takeover') {
      await operator('takeover');
      await operator('resume');
    } else await guest('end');
    resolve('SINK_LEAK');
    await assert.rejects(pending);
    assert.equal(current().state.phase, 'intake');
    if (action === 'takeover') await operator('end');
  }
});

test('idle sessions expire and active rooms have a hard limit even if both peers poll', async t => {
  const {open, advance, service, id} = await setup(t);
  const {guest, operator} = await open();
  advance(20_000);
  await guest('poll');
  advance(10_000);
  await assert.rejects(operator('poll'), denied);
  assert.equal(service.active(owner, id), false);
  const active = await open();
  for (let i=0;i<30;i++) {
    await active.guest('poll');
    await active.operator('poll');
    advance(20_000);
  }
  await assert.rejects(active.guest('poll'), denied);
});

test('participant request pauses the assistant until the supervisor actually takes over then resumes', async t => {
  const {open, current} = await setup(t);
  const {guest, operator} = await open();
  await guest('request');
  const poll = await operator('poll');
  assert.ok('requested' in poll && poll.requested && !poll.human);
  const paused = current().revision;
  await assert.rejects(operator('resume'), conflict);
  await assert.rejects(guest('turn', 'My kitchen sink is leaking.'), conflict);
  await operator('takeover');
  assert.equal(current().revision, paused);
  await assert.rejects(guest('turn', 'My kitchen sink is leaking.'), conflict);
  const resumed = await operator('resume');
  assert.ok('prompt' in resumed && resumed.prompt?.includes('Unit 4B'));
  await guest('turn', 'My kitchen sink is leaking.');
  assert.equal(current().state.phase, 'safety');
});
