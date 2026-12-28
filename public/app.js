'use strict';

const byId = id => document.getElementById(id);
const live = new URLSearchParams(location.search).get('live') === '1';
const query = live ? '?live=1' : '';
const transcript = byId('transcript');
const message = byId('message');
const dialog = byId('decision');
const statusNames = {
  collecting: 'Awaiting quote', confirming: 'Unconfirmed',
  pending: 'Needs review', approved: 'Approved', declined: 'Declined'
};
const money = cents => cents === null ? '—' : '$' + (cents / 100).toFixed(cents % 100 ? 2 : 0);
let state;
let ownerToken;
let busy = false;
let refreshing = false;
let revision = 0;
let reviewed;
let connectionError = false;

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
function timestamp(at) {
  const date = new Date(at);
  const time = element('time', '', date.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'}));
  time.dateTime = at;
  time.title = date.toLocaleString();
  return time;
}
function addSpeech(event) {
  const fromAgent = event.actor === 'agent';
  const article = element('article', 'message ' + event.actor);
  const avatar = element(fromAgent ? 'img' : 'span', 'avatar');
  if (fromAgent) {
    avatar.src = '/logo.svg';
    avatar.alt = '';
  } else avatar.append(icon('person'));
  const content = element('div');
  const speaker = element('p', 'speaker', fromAgent ? 'FixLoop Voice' : 'Contractor');
  speaker.append(timestamp(event.at));
  content.append(speaker, element('p', 'bubble', event.text));
  article.append(avatar, content);
  transcript.append(article);
}

function historyEntry(event) {
  const total = money(event.amountCents);
  const steps = {
    greeting: ['phone', live ? 'Call started' : 'Simulation started', state.repair.contractor],
    quoted: ['quote', 'Quote received · ' + total],
    corrected: ['edit', event.text],
    confirmed: ['check', 'Contractor confirmed ' + total],
    approved: ['check', 'Owner approved ' + total],
    declined: ['close', 'Owner declined ' + total],
    interrupt: ['phone', event.text]
  };
  const step = steps[event.type];
  if (!step) return;
  const [symbol, title, detail] = step;
  const item = element('li');
  const badge = element('span', 'activity-icon' + (['corrected', 'declined'].includes(event.type) ? ' revised' : ''));
  badge.append(icon(symbol));
  const line = element('div');
  line.append(element('p', '', title));
  if (detail || event.version) line.append(element('small', '', detail || 'Quote v' + event.version));
  item.append(badge, line, timestamp(event.at));
  byId('events').prepend(item);
}
function showError(text) {
  byId('error').textContent = text;
  byId('error').hidden = !text;
}
function buttons() {
  const blocked = !state || busy || connectionError;
  byId('reset').disabled = busy || !state;
  message.disabled = blocked;
  byId('first').disabled = blocked || state.amountCents !== null;
  byId('correct').disabled = blocked || !state.amountCents || state.amountCents === 28000;
  byId('confirm').disabled = blocked || state.status !== 'confirming';
  byId('send-message').disabled = blocked || !message.value.trim();
  byId('review').disabled = blocked || state.status !== 'pending';
}
function render(session) {
  const next = session.state;
  const changed = !state || next.id !== state.id;
  const oldCount = changed ? 0 : state.events.length;
  ownerToken = session.ownerToken;
  state = next;
  if (dialog.open && (changed || state.version !== reviewed.version || state.status !== 'pending')) {
    dialog.close();
    showError('The quote changed. Review the latest amount before deciding.');
  }
  if (changed) {
    transcript.replaceChildren();
    byId('events').replaceChildren();
    byId('repair').textContent = state.repair.title;
    byId('unit').textContent = state.repair.unit;
    byId('contractor').textContent = state.repair.contractor;
    message.value = '';
  }
  const follow = changed || !live || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 50;
  for (const event of state.events.slice(oldCount)) {
    if (event.actor === 'agent' || event.actor === 'contractor') addSpeech(event);
    historyEntry(event);
  }
  const {amountCents, status, events} = state;
  const total = money(amountCents);
  const done = status === 'approved' || status === 'declined';
  byId('status').className = status;
  byId('status').textContent = statusNames[status];
  byId('amount').textContent = total;
  const quote = events.findLast(e => e.type === 'quoted' || e.type === 'corrected');
  const old = quote?.type === 'corrected' && events.findLast(e => e.seq < quote.seq && ['quoted','corrected'].includes(e.type));
  byId('old').textContent = old && amountCents ? money(old.amountCents) : '';
  byId('guidance').textContent = {
    collecting: 'The contractor must provide and confirm a total before the owner can review it.',
    confirming: 'Waiting for the contractor to confirm ' + total + '. Only the latest quote can be approved.',
    pending: 'The contractor confirmed ' + total + '. The owner can now approve or decline this quote.',
    approved: 'The owner approved ' + total + '. No payment or dispatch was made.',
    declined: 'The owner declined ' + total + '. No work was authorized.'
  }[status];
  byId('badge').replaceChildren(icon(done ? (status === 'approved' ? 'check' : 'close') : status === 'pending' ? 'person' : 'lock').firstChild);
  byId('review').hidden = status !== 'pending' || !ownerToken;
  byId('review').textContent = 'Review ' + total + ' as owner';
  byId('composer').hidden = done || live;
  byId('end').hidden = !done;
  byId('end').textContent = 'Decision recorded.' + (live ? '' : ' Reset the demo to try another quote.');
  byId('confirm').querySelector('span').textContent = status === 'confirming' ? 'Confirm ' + total : 'Confirm';
  byId('first').classList.toggle('suggested', !amountCents);
  byId('correct').classList.toggle('suggested', amountCents === 18000);
  byId('confirm').classList.toggle('suggested', status === 'confirming' && amountCents !== 18000);
  if (follow && state.events.length > oldCount) transcript.scrollTop = transcript.scrollHeight;
  buttons();
}

async function request(route, data, token) {
  const headers = {'Content-Type':'application/json'};
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch('/api/' + route + query, {
    method: data ? 'POST' : 'GET', headers, body: JSON.stringify(data), signal: AbortSignal.timeout(10000)
  });
  const session = await response.json();
  if (!response.ok) throw new Error(session.error || 'Could not update this work order.');
  return session;
}
async function refresh() {
  if (busy || refreshing || document.hidden) return;
  refreshing = true;
  const before = revision;
  try {
    const session = await request('session');
    if (revision !== before) return;
    if (connectionError) showError('');
    connectionError = false;
    if (!state || state.id !== session.state.id || state.events.length !== session.state.events.length) render(session);
  } catch (error) {
    if (revision !== before) return;
    connectionError = true;
    if (dialog.open) dialog.close();
    showError(error.message);
    if (!state) byId('guidance').textContent = 'Waiting for a session…';
  } finally {
    refreshing = false;
    buttons();
  }
}
async function submit(route, data = {}, token) {
  if (busy) return;
  revision++;
  busy = true;
  buttons();
  showError('');
  try {
    const session = await request(route, { ...data, requestId: crypto.randomUUID() }, token);
    connectionError = false;
    if (route === 'turn') message.value = '';
    render(session);
    if (route === 'turn' && state.status === 'pending' && window.innerWidth <= 740) {
      byId('review').scrollIntoView({block:'nearest'});
    }
  } catch (error) {
    showError(error.message);
  } finally {
    busy = false;
    buttons();
  }
}

if (live) {
  byId('mode').replaceChildren(icon('phone'), 'Call monitor');
  byId('back').hidden = false;
  byId('reset').hidden = true;
  byId('composer').hidden = true;
  byId('notice').textContent = 'Monitoring the latest call. Decisions are recorded locally. No payment or dispatch is made.';
} else {
  byId('reset').onclick = () => submit('reset');
  byId('first').onclick = () => submit('turn', {text:'The quote is $180.'});
  byId('correct').onclick = () => submit('turn', {text:'Actually, make that $280.'});
  byId('confirm').onclick = () => submit('turn', {text:'Yes, I confirm ' + money(state.amountCents) + '.'});
  message.oninput = buttons;
  byId('composer').onsubmit = async event => {
    event.preventDefault();
    if (!message.value.trim()) return;
    await submit('turn', {text:message.value.trim()});
    if (!byId('composer').hidden && state.status !== 'pending') message.focus();
  };
}

byId('review').onclick = () => {
  reviewed = {version:state.version, token:ownerToken};
  const total = money(state.amountCents);
  byId('details').textContent = state.repair.contractor + ' confirmed ' + total + ' for the ' +
    state.repair.title.toLowerCase() + ' in ' + state.repair.unit + ' (quote v' + state.version + ').';
  byId('effect').textContent = 'This decision is final for this session. It records the owner’s choice locally without paying or dispatching anyone.';
  byId('approve').textContent = 'Approve ' + total;
  dialog.showModal();
};
for (const decision of ['approve', 'decline']) {
  byId(decision).onclick = () => {
    dialog.close();
    submit('decision', {version:reviewed.version, decision}, reviewed.token);
  };
}

refresh();
document.addEventListener('visibilitychange', refresh);
setInterval(refresh, live ? 1500 : 3500);
