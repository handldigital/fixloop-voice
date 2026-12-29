'use strict';

const byId = id => document.getElementById(id);
const owner = /^\/owner\/?$/.test(location.pathname);
if (!owner && new URLSearchParams(location.search).get('live') === '1') location.replace('/owner');
document.body.className = owner ? 'owner-view' : 'demo-view';
if (owner) document.title = 'Owner inbox · FixLoop Voice';
const transcript = byId('transcript');
const message = byId('message');
const dialog = byId('decision');
const statusNames = {
  collecting: 'Awaiting quote', confirming: 'Unconfirmed',
  pending: 'Needs review', approved: 'Approved', declined: 'Declined'
};
const money = cents => cents == null ? '—' : (cents / 100).toLocaleString('en-US', {
  style:'currency', currency:'USD', minimumFractionDigits:cents % 100 ? 2 : 0
});
let csrf;
let selected;
let filter = 'all';
let calls = [];
let nextPage;
let notice = '';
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
    avatar.src = '/owner/logo.svg';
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
    greeting: ['phone', owner ? 'Call started' : 'Simulation started', state.repair.contractor],
    quoted: ['quote', 'Quote received · ' + total],
    corrected: ['edit', event.text],
    confirmed: ['check', 'Contractor confirmed ' + total],
    approved: ['check', 'Owner approved ' + total],
    declined: ['close', 'Owner declined ' + total],
    interrupt: ['phone', event.text]
  };
  // A withdrawn quote must not leave a previous confirmation at the top of history.
  if (event.type === 'reply' && event.amountCents == null && state.events[event.seq-2]?.amountCents)
    steps.reply = ['close','Previous quote withdrawn'];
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
function feedback(text) {
  notice = text;
  showError(text);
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
  byId('refresh').disabled = busy;
  byId('logout').disabled = busy;
  byId('more').disabled = busy;
  byId('login').querySelector('button').disabled = busy;
}
const finished = status => ['approved','declined'].includes(status);
const callRef = id => 'Call ' + id.slice(0,8).toUpperCase();
function dateTime(value) {
  return new Date(value).toLocaleString([], {
    month:'short', day:'numeric', hour:'numeric', minute:'2-digit'
  });
}
function render(session) {
  const next = session.state;
  const changed = !state || next.id !== state.id;
  const oldCount = changed ? 0 : state.events.length;
  ownerToken = session.ownerToken;
  state = next;
  if (dialog.open && (changed || state.version !== reviewed.version ||
      state.amountCents !== reviewed.amountCents || state.status !== 'pending')) {
    dialog.close();
    feedback('This quote has changed. Check the current amount before deciding.');
  }
  byId('empty').hidden = true;
  byId('detail').hidden = false;
  byId('await').hidden = true;
  if (changed) {
    transcript.replaceChildren();
    byId('events').replaceChildren();
    byId('repair').textContent = state.repair.title;
    byId('unit').textContent = state.repair.unit;
    byId('contractor').textContent = state.repair.contractor;
    message.value = '';
  }
  const follow = changed || !owner || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 50;
  for (const event of state.events.slice(oldCount)) {
    if (event.actor === 'agent' || event.actor === 'contractor') addSpeech(event);
    historyEntry(event);
  }
  const {amountCents, status, events} = state;
  const total = money(amountCents);
  const done = finished(status);
  byId('status').className = status;
  if (byId('status').textContent !== statusNames[status]) byId('status').textContent = statusNames[status];
  byId('amount').textContent = total;
  byId('version').textContent = amountCents ? 'Quote v' + state.version : '';
  const first = events.find(e => e.type === 'quoted')?.amountCents;
  byId('change').hidden = first == null || !amountCents || first === amountCents;
  if (!byId('change').hidden) {
    byId('old').textContent = money(first);
    byId('delta').textContent = (first < amountCents ? '+' : '−') + money(Math.abs(first - amountCents));
  }
  const reviewer = session.reviewer === byId('account').textContent ? 'You' : session.reviewer || 'The owner';
  byId('guidance').textContent = {
    collecting: 'The contractor must provide and confirm one total before you can review it.',
    confirming: 'Waiting for the contractor to confirm ' + total + '. Only the latest quote can be approved.',
    pending: 'The contractor confirmed ' + total + '. Check the conversation before you decide.',
    approved: reviewer + ' approved ' + total + '. No payment or dispatch was made.',
    declined: reviewer + ' declined ' + total + '. No work was authorized.'
  }[status];
  if (owner) {
    byId('origin').textContent = session.simulated ? 'Practice call' : 'Inbound call';
    byId('call-ref').textContent = callRef(state.id) + ' · ' + dateTime(session.startedAt) +
      (session.endedAt ? ' · Ended' : '');
    if (session.endedAt && !done && status !== 'pending')
      byId('guidance').textContent = 'The call ended without a confirmed total. No decision is available.';
    byId('repair-summary').hidden = !session.summary?.text;
    const summary = session.summary?.text || '';
    if (byId('summary').textContent !== summary) byId('summary').textContent = summary;
    byId('summary-source').textContent = session.summary?.source === 'model' ?
      'AI-assisted · Check against the transcript.' : 'From the work order and quote history';
  }
  byId('badge').replaceChildren(icon(done ? (status === 'approved' ? 'check' : 'close') : status === 'pending' ? 'person' : 'lock').firstChild);
  byId('review').hidden = status !== 'pending' || (owner ? !csrf : !ownerToken);
  byId('review').textContent = 'Review ' + total + (owner ? ' quote' : ' as owner');
  byId('composer').hidden = done || owner;
  byId('end').hidden = !done;
  byId('end').textContent = 'Decision recorded.' + (owner ? '' : ' Reset the demo to try another quote.');
  byId('confirm').querySelector('span').textContent = status === 'confirming' ? 'Confirm ' + total : 'Confirm';
  byId('first').classList.toggle('suggested', !amountCents);
  byId('correct').classList.toggle('suggested', amountCents === 18000);
  byId('confirm').classList.toggle('suggested', status === 'confirming' && amountCents !== 18000);
  if (follow && state.events.length > oldCount) {
    transcript.scrollTop = transcript.scrollHeight;
    byId('events').scrollTop = 0;
  }
  buttons();
}

async function request(route, data, token) {
  const headers = {'Accept':'application/json'};
  if (data) headers['Content-Type'] = 'application/json';
  if (owner && data && csrf) headers['X-CSRF-Token'] = csrf;
  if (token) headers.Authorization = 'Bearer ' + token;
  let response;
  try {
    response = await fetch((owner ? '/api/owner/' : '/api/') + route, {
      method: data ? 'POST' : 'GET', headers, body: JSON.stringify(data),
      signal: AbortSignal.timeout(10000), cache:'no-store', redirect:'error'
    });
  } catch {
    throw new Error('Connection interrupted. Check the current status before trying again.');
  }
  const result = response.status === 204 ? {} : await response.json().catch(() => null);
  if (!response.ok || !result) {
    const err = new Error(result?.error || 'Unable to load the current status.');
    err.status = response.status;
    throw err;
  }
  return result;
}

function visibleCalls() {
  return calls.filter(c => filter === 'all' || (filter === 'done' ? finished(c.status) : c.status === filter));
}
function callRow(call) {
  const button = element('button','call-row');
  const label = element('span','row');
  label.append(element('strong','',call.repair.unit),element('strong','',money(call.amountCents)));
  const info = element('span','row');
  const unconfirmed = call.endedAt && ['collecting','confirming'].includes(call.status);
  info.append(element('span','tag ' + call.status,unconfirmed ? 'No confirmation' : statusNames[call.status]));
  const name = element('span','call-name',call.repair.title);
  const meta = element('span','call-date',(call.simulated ? 'Practice · ' : '') + dateTime(call.startedAt));
  info.append(element('small','',call.id.slice(0,8).toUpperCase()));
  button.append(label, name, meta, info);
  button.dataset.id = call.id;
  button.setAttribute('aria-current',String(call.id === selected));
  button.onclick = () => selectCall(call.id,true);
  return button;
}
function renderCalls() {
  const list = byId('calls');
  const visible = visibleCalls();
  const focused = list.contains(document.activeElement) && document.activeElement.dataset.id;
  const signature = JSON.stringify(visible);
  if (list.signature !== signature) {
    list.signature = signature;
    list.replaceChildren(...visible.map(callRow));
    if (focused) Array.from(list.children).find(b => b.dataset.id === focused)?.focus({preventScroll:true});
  } else {
    for (const row of list.children) row.setAttribute('aria-current',String(row.dataset.id === selected));
  }
  byId('no-calls').hidden = !!visible.length;
  byId('no-calls').textContent = !calls.length ? 'No calls yet' :
    nextPage ? 'No matching calls on these pages.' : 'No calls match this filter.';
  byId('more').hidden = !nextPage;
  byId('sync').textContent = 'Updated ' + new Date().toLocaleTimeString([], {hour:'numeric',minute:'2-digit'}) +
    ' · Auto-refresh on';
}
function updateQueue(page,append) {
  const merged = append ? [...calls,...page.calls] : [...page.calls,...calls];
  const ids = new Set();
  calls = merged.filter(c => {
    if (ids.has(c.id)) return false;
    ids.add(c.id);
    return true;
  });
  if (append || calls.length <= page.calls.length) nextPage = page.next;
  if (!selected) selected = visibleCalls()[0]?.id || calls[0]?.id;
  renderCalls();
}
function selectCall(id,focus) {
  if (busy || dialog.open) return;
  selected = id;
  state = undefined;
  byId('detail').hidden = true;
  byId('empty').hidden = true;
  byId('await').hidden = false;
  byId('await').textContent = 'Opening call…';
  feedback('');
  renderCalls();
  run(async current => {
    const result = await request('calls/' + encodeURIComponent(id));
    if (!current()) return;
    render(result);
    if (focus && window.innerWidth <= 960) byId('repair').focus();
  });
}
function showInbox() {
  byId('workspace').hidden = false;
  byId('notice').hidden = false;
  if (!owner) return;
  byId('signin').hidden = true;
  byId('owner-tools').hidden = false;
  byId('inbox').hidden = false;
  byId('source').hidden = false;
  byId('notice').textContent = 'Decisions apply to one confirmed quote. They do not trigger payment or dispatch.';
}
function signedOut(disabled = false) {
  revision++;
  busy = false;
  csrf = state = ownerToken = reviewed = selected = nextPage = undefined;
  calls = [];
  filter = 'all';
  for (const item of byId('filters').children) item.setAttribute('aria-pressed',String(item.dataset.filter === filter));
  dialog.close();
  for (const id of ['workspace','notice','owner-tools','await','detail']) byId(id).hidden = true;
  for (const id of ['transcript','events','calls','details','account','summary','repair','contractor',
    'unit','amount','old','delta','origin','call-ref','guidance','approve','decline','review']) byId(id).replaceChildren();
  byId('calls').signature = undefined;
  byId('login').reset();
  byId('signin').hidden = false;
  byId('setup').hidden = !disabled;
  byId('login').hidden = disabled;
  byId('login-hint').hidden = disabled;
  buttons();
}
function authenticated(session) {
  csrf = session.csrf;
  byId('account').textContent = session.owner;
  byId('login').reset();
  showInbox();
}
async function load(current) {
  if (!owner) {
    const result = await request('session');
    if (current()) render(result);
    return;
  }
  if (!csrf) {
    const session = await request('session');
    if (!current()) return;
    authenticated(session);
  }
  const page = await request('calls');
  if (!current()) return;
  updateQueue(page,false);
  if (!selected) {
    byId('await').hidden = true;
    byId('empty').hidden = false;
    return;
  }
  const detail = await request('calls/' + encodeURIComponent(selected));
  if (current()) {
    const record = calls.find(call => call.id === selected);
    if (record) {
      record.status = detail.state.status;
      record.amountCents = detail.state.amountCents;
      record.endedAt = detail.endedAt;
      renderCalls();
    }
    render(detail);
  }
}

// A manual action supersedes an in-flight background read. An old response must
// never change the selected call, clear a warning, or reopen a signed-out view.
async function run(action, background = false) {
  if (busy || (background && (refreshing || document.hidden || (owner && !csrf)))) return;
  if (background) refreshing = true;
  else busy = true;
  const ticket = ++revision;
  const current = () => ticket === revision;
  buttons();
  try {
    await action(current);
    if (!current()) return;
    connectionError = false;
    showError(notice);
  } catch (error) {
    if (!current()) return;
    if (owner && (error.status === 401 || error.status === 403 || (error.status === 503 && !csrf))) {
      const wasLoggedIn = !!csrf;
      signedOut(error.status === 503);
      if (wasLoggedIn) feedback('Your session expired. Sign in again to see the current quote.');
      else if (error.status === 403) feedback(error.message);
      return;
    }
    connectionError = true;
    if (dialog.open) dialog.close();
    byId('await').hidden = true;
    showError(error.message);
    if (owner && !csrf) signedOut();
  } finally {
    if (background) refreshing = false;
    if (current()) busy = false;
    buttons();
  }
}
const refresh = () => run(load,true);
function submit(route,data = {},token) {
  feedback('');
  run(async current => {
    let session;
    try {
      session = await request(route, { ...data, requestId:crypto.randomUUID() }, token);
    } catch (err) {
      if (err.status === 409 && current()) {
        feedback('The quote changed. Check the latest amount before deciding.');
        await load(current);
        return;
      }
      throw err;
    }
    if (!current()) return;
    if (route === 'turn') message.value = '';
    if (owner) {
      calls = calls.map(c => c.id === selected ? {...c,status:session.state.status} : c);
      renderCalls();
    }
    render(session);
    if (route === 'turn' && state.status === 'pending' && window.innerWidth <= 740)
      byId('review').scrollIntoView({block:'nearest'});
    if (route === 'turn' && !byId('composer').hidden && state.status !== 'pending')
      requestAnimationFrame(() => message.focus({preventScroll:true}));
  });
}
if (owner) {
  byId('login').onsubmit = event => {
    event.preventDefault();
    feedback('');
    run(async current => {
      const data = {username:byId('username').value.trim(),password:byId('password').value};
      byId('password').value = '';
      const session = await request('login',data).catch(error => {
        if (error.status === 401) {
          feedback('Check your username and password and try again.');
          return;
        }
        throw error;
      });
      if (!session || !current()) return;
      authenticated(session);
      await load(current);
    });
  };
  byId('logout').onclick = () => run(async current => {
    feedback('');
    try {
      await request('logout',{});
      if (current()) signedOut();
    } catch (error) {
      if (!current()) return;
      signedOut();
      if (error.status !== 401)
        feedback('Could not confirm sign out on the server. Close this window and clear the site cookies on shared devices.');
    }
  });
  byId('refresh').onclick = () => {
    feedback('');
    run(load);
  };
  byId('more').onclick = () => run(async current => {
    const page = await request('calls?before=' + encodeURIComponent(nextPage));
    if (current()) updateQueue(page,true);
  });
  for (const button of byId('filters').children) button.onclick = () => {
    if (busy) return;
    filter = button.dataset.filter;
    for (const item of byId('filters').children) item.setAttribute('aria-pressed',String(item === button));
    renderCalls();
    const first = visibleCalls()[0];
    if (first && !visibleCalls().some(c => c.id === selected)) selectCall(first.id,false);
  };
  window.addEventListener('pagehide',() => signedOut());
  window.addEventListener('pageshow',event => { if (event.persisted) run(load); });
} else {
  showInbox();
  byId('demo-tools').hidden = false;
  byId('reset').onclick = () => submit('reset');
  byId('first').onclick = () => submit('turn', {text:'The quote is $180.'});
  byId('correct').onclick = () => submit('turn', {text:'Actually, make that $280.'});
  byId('confirm').onclick = () => submit('turn', {text:'Yes, I confirm ' + money(state.amountCents) + '.'});
  message.oninput = buttons;
  byId('composer').onsubmit = event => {
    event.preventDefault();
    if (message.value.trim()) submit('turn', {text:message.value.trim()});
  };
}
byId('review').onclick = () => {
  reviewed = {id:state.id,version:state.version,amountCents:state.amountCents,token:ownerToken};
  const total = money(state.amountCents);
  byId('details').textContent = state.repair.contractor + ' confirmed ' + total + ' for the ' +
    state.repair.title.toLowerCase() + ' in ' + state.repair.unit + ' (quote v' + state.version + ').';
  byId('effect').textContent = (owner ? callRef(state.id) + '. ' : '') +
    'This decision is final. No payment or dispatch will be made.';
  byId('approve').textContent = 'Approve ' + total;
  byId('decline').textContent = 'Decline ' + total;
  dialog.showModal();
};
for (const decision of ['approve','decline']) byId(decision).onclick = () => {
  dialog.close();
  if (!reviewed || !state || state.id !== reviewed.id || state.status !== 'pending' ||
      reviewed.version !== state.version || reviewed.amountCents !== state.amountCents ||
      busy || connectionError) {
    feedback('Please reopen the current quote to make your decision.');
    return;
  }
  const route = owner ? 'calls/' + encodeURIComponent(reviewed.id) + '/decision' : 'decision';
  submit(route,{version:reviewed.version,amountCents:reviewed.amountCents,decision}, reviewed.token);
};
run(load);
document.addEventListener('visibilitychange',refresh);
setInterval(refresh,owner ? 3500 : 5000);
