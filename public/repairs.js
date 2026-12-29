(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const roles = {
    tenant: ['Tenant', 'Check safety and consent'],
    plumber: ['Plumber', 'Confirm the total'],
    owner: ['Owner', 'Review the quote'],
    schedule: ['Plumber', 'Offer a visit window'],
    booking: ['Tenant', 'Confirm the visit'],
    work: ['Plumber', 'Report the repair'],
    update: ['Tenant', 'Verify the fix']
  };
  const dollars = cents => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  const node = (tag, text) => {
    const item = document.createElement(tag);
    item.textContent = text;
    return item;
  };
  let csrf, selected, pin, timer;
  let data = { cases: [], enabled: false };
  let busy = false;
  let uploadLink;
  const photoLabels = {
    requested: ['Waiting for a photo', 'The private link expires in 15 minutes. Refresh after upload.'],
    uploaded: ['Ready for review', 'Review the image before approving the quote.'],
    accepted: ['Photo accepted', 'The owner still decides on the amount separately.'],
    rejected: ['New photo needed', 'The previous photo was removed.'],
    expired: ['Link or photo expired', 'Request a new image before approving.']
  };

  function details(repair) {
    const {context, state, evidence, id, calling, room} = repair;
    const {quote}=state;
    const active = state.status === 'active' && !calling && !room;
    el('unit').textContent = context.unit + ' · Practice property';
    el('history').textContent = context.priorResolved ? context.priorResolved + ' previous verified repairs for this unit. Check for a repeat leak.' : 'No previous verified repairs on file.';
    el('provider').textContent = state.permission ? context.vendor || 'Manual assignment needed' : 'Awaiting permission';
    el('provider-note').textContent = !state.permission ? 'Confirm safety and ask the tenant before sharing details.' :
      quote.status==='approved' ? 'Quote approved. Entry requires separate consent.' :
      quote.status==='declined' ? 'Quote declined. No work authorized.' : 'Quote only. No permission to enter.';
    el('visit').textContent = state.bookedSlot || state.proposedSlot || 'No visit arranged';
    el('visit-note').textContent = state.status==='escalated' ? 'Paused for human review.' : state.tenantConfirmed ? 'Tenant verified the repair.' : state.workReported ? 'Waiting for tenant verification.' : state.bookedSlot ? 'Confirmed by the tenant.' : state.proposedSlot ? 'Waiting for the tenant.' : 'A visit requires an approved quote.';
    el('supervisor').hidden = !data.local || !active || state.role==='owner';
    el('room-link').href = '/owner/supervision.html?case=' + encodeURIComponent(id);
    const canRequest = active && state.permission && ['plumber','owner'].includes(state.role) && state.phase!=='confirm';
    el('photo-panel').hidden = !evidence && !canRequest;
    const [label,note] = evidence ? photoLabels[evidence.status] : ['Optional evidence','Use a fictional photo. Requesting one pauses approval until the photo is accepted.'];
    el('photo-state').textContent = label;
    el('photo-description').textContent = note;
    const show = ['uploaded','accepted'].includes(evidence?.status) && evidence.expiresAt > Date.now();
    el('photo').hidden = !show;
    if(show) el('photo').src = '/api/owner/evidence/' + id + '/' + evidence.requestId;
    else el('photo').removeAttribute('src');
    el('request-photo').hidden = !canRequest || ['accepted','uploaded'].includes(evidence?.status);
    el('request-photo').textContent = evidence?.status==='requested' ? 'Replace link' : 'Create upload link';
    el('accept-photo').hidden = el('reject-photo').hidden = !canRequest || evidence?.status!=='uploaded';
    el('upload').hidden = !canRequest || !uploadLink || evidence?.status!=='requested' || uploadLink.evidence.requestId!==evidence.requestId;
    if(el('upload').hidden) el('upload').removeAttribute('href');
    else el('upload').href = uploadLink.path;
  }

  async function photoAction(decision) {
    if(busy) return;
    const c=data.cases.find(item=>item.id===selected);
    lock(true);
    try {
      const response = await request('evidence',{id:c.id, revision:c.revision,
        action:decision?'review':'create',requestId:c.evidence?.requestId,decision});
      uploadLink=decision?null:response;
      el('notice').hidden=true;
      render(await request('repairs'),selected);
      if(!decision) el('upload').focus();
    } catch(error) {
      el('notice').hidden=false;
      el('notice').textContent=error.message;
    } finally {lock(false);}
  }
  el('request-photo').onclick=()=>photoAction();
  el('accept-photo').onclick=()=>photoAction('accept');
  el('reject-photo').onclick=()=>photoAction('reject');

  function scripts(state) {
    const total = state.quote.amountCents;
    return {
      intake: ['My kitchen sink is leaking.', 'Water is near an outlet.'],
      safety: ['Contained drip', 'Water is near an outlet.'],
      permission: ['Yes, request a quote', 'Can the plumber enter?', 'No'],
      quote: total ? ['Yes', ...(total === 18000 ? ['Actually, make that $280'] : []), 'Repeat'] : ['The total is $180.', 'I am unavailable'],
      decision: ['Approve', 'Decline', 'What changed?'],
      confirm: ['Yes, confirm', 'No'],
      availability: ['Tomorrow morning', 'Tomorrow afternoon', 'I am unavailable'],
      slot: ['Yes, book it', 'No'],
      report: ['Repair completed', 'Unable to complete the repair'],
      verify: ['The leak is fixed', 'It is still leaking'],
      acknowledge: ['I got it', 'Repeat']
    }[state.phase];
  }

  function doneLabel(state) {
    return state.status==='escalated' ? 'Paused for human review' : state.tenantConfirmed ? 'Repair verified' : 'Decision delivered';
  }
  function renderCase(repair) {
    const { state, events, calling, id } = repair;
    const { status, quote, role } = state;
    const active = status === 'active';
    const first=quote.events.find(event=>event.type==='quoted')?.amountCents;
    const delta=quote.amountCents&&first ? quote.amountCents-first : 0;
    const steps = Object.keys(roles).filter(key => quote.status!=='declined'||['tenant','plumber','owner','update'].includes(key));
    const index = steps.indexOf(role);
    const blocked = role==='owner' && repair.evidence && repair.evidence.status!=='accepted';
    details(repair);
    el('next-step').textContent = repair.room ? 'Listening room open. End the room and refresh to continue here.' :
      !active ? (doneLabel(state)) : blocked ? 'Photo review required before approval.' :
      (role==='owner' ? (state.phase==='confirm' ? 'Confirm your decision on ' : delta ? 'Review the corrected total of ' : 'Review the confirmed total of ') + dollars(quote.amountCents) :
      state.phase==='acknowledge' ? 'Confirm the tenant received the decision.' : roles[role][1]);
    const done = status === 'complete';
    el('case-id').textContent = 'Unit 4B   /   ' + id.slice(0, 6);
    el('amount').textContent = quote.amountCents ? dollars(quote.amountCents) : '—';
    el('quote-status').textContent = {
      collecting: 'Awaiting quote', confirming: 'Unconfirmed', pending: 'Owner review',
      approved: 'Approved', declined: 'Declined'
    }[quote.status];
    el('last-total').textContent = delta
      ? 'Originally ' + dollars(first) + '   ·   ' + (delta > 0 ? '+' : '−') + dollars(Math.abs(delta)) : '';
    el('progress').replaceChildren(...steps.map((key, i) => {
      const [name, detail]=key==='update'&&quote.status==='declined'?['Tenant','Acknowledge the decision']:roles[key];
      const item = document.createElement('li');
      const past = done || i < index;
      item.className = past ? 'past' : '';
      if (i === index && !done) item.setAttribute('aria-current', 'step');
      const body = node('div', name);
      body.append(node('small', detail));
      item.append(node('span', past ? '✓' : i + 1), body);
      return item;
    }));
    el('step').textContent = 'Step ' + (index + 1) + ' of ' + steps.length;
    el('role').textContent = roles[role][0];
    el('call-status').textContent = calling ? 'Call in progress' : active ? 'Practice' : done ? 'Complete' : 'Human review';
    const log = el('transcript');
    log.replaceChildren(...events.map(event => {
      const item = document.createElement('div');
      item.className = event.speaker;
      const speaker = event.speaker === 'agent' ? 'FixLoop' : event.speaker === 'caller'
        ? roles[event.role]?.[0] || 'Caller' : 'System';
      item.append(node('strong', speaker), node('p', event.text));
      return item;
    }));
    log.scrollTop = log.scrollHeight;
    el('summary').hidden = active;
    el('summary').textContent = done
      ? (state.tenantConfirmed ? 'Tenant confirmed the leak is fixed. Closed at the approved quote of ' + dollars(quote.amountCents) + '.' : 'Quote declined. Tenant acknowledgment recorded.')
      : 'Human review required · ' + state.outcome;
    el('reply-form').hidden = calling || !active || repair.room;
    el('reply').value = '';
    el('reply').placeholder = 'Reply as ' + roles[role][0].toLowerCase() + '…';
    el('examples').replaceChildren(...(scripts(state) || []).map(line => {
      const button = node('button', line);
      button.type = 'button';
      button.onclick = () => {
        el('reply').value = line;
        el('reply').dispatchEvent(new Event('input', { bubbles: true }));
        el('reply').focus();
      };
      return button;
    }));
    el('consent').checked = false;
    el('phone').hidden = !!blocked || repair.room || !data.enabled || !active || data.cases.some(c => c.calling);
    el('consent-label').textContent = 'I consent to one automated call to my configured test phone for this step (' + roles[role][0] + ').' + (data.monitorEnabled && role!=='owner' ? ' The tester must consent by PIN to supervisor listening and takeover.' : '');
    el('pin').hidden = !calling || !pin;
    el('pin').textContent = calling && pin ? 'Enter on the phone keypad · ' + pin : '';
  }

  function lock(value) {
    busy = value;
    for (const item of document.querySelectorAll('main button, main select, main input')) {
      if (!item.closest('#voice-controls')) item.disabled = busy;
    }
    el('callback').disabled = busy || !el('consent').checked;
  }

  function render(payload, prefer) {
    data = payload;
    el('monitor').hidden = !data.monitorEnabled;
    const repair = data.cases.find(c => c.id === prefer) || data.cases[0];
    selected = repair?.id;
    pin = payload.pin || (repair?.calling ? pin : null);
    const picker = el('cases');
    picker.replaceChildren(...data.cases.map(c => new Option(
      c.id.slice(0, 6) + ' · ' + (c.calling ? 'In call' : c.state.status === 'active'
        ? roles[c.state.role][0] : c.state.status), c.id, false, c.id === selected
    )));
    const calling = data.cases.some(c => c.calling);
    picker.hidden = data.cases.length < 2 || calling;
    el('start').hidden = calling;
    el('refresh').hidden = false;
    el('welcome').hidden = !!repair;
    el('welcome-status').textContent = 'Select “New repair” to begin. Only use fictional details.';
    el('workspace').hidden = !repair;
    if (repair) renderCase(repair);
    document.dispatchEvent(new CustomEvent('repair-render', { detail: { repair: repair || null, enabled: data.enabled } }));
  }

  async function request(path, body) {
    const response = await fetch('/api/owner/' + path, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify(body)
    } : { cache: 'no-store' });
    const payload = await response.json();
    if (!response.ok) {
      const error = new Error(payload.error || 'Unable to load this repair.');
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  async function run(action, extra = {}) {
    if (busy) return;
    clearTimeout(timer);
    lock(true);
    el('notice').hidden = true;
    const current = data.cases.find(c => c.id === selected);
    try {
      if (!csrf) csrf = (await request('session')).csrf;
      let body;
      if (action === 'start') body = { action };
      else if (action) {
        if (!current || current.calling || current.state.status !== 'active') return;
        body = { action, id: current.id, revision: current.revision, ...extra };
      }
      const next = await request('repairs', body);
      const dialing = next.cases.find(c => c.calling);
      render(next, dialing?.id || (action === 'start' ? null : selected));

    } catch (error) {
      el('consent').checked = false;
      el('notice').hidden = false;
      el('notice').textContent = error.message;
      if ([401, 403].includes(error.status) || !csrf) {
        csrf = null;
        el('pin').textContent = '';
        pin = null;
        el('workspace').hidden = el('start').hidden = el('cases').hidden = true;
        el('welcome').hidden = el('login').hidden = false;
        el('welcome-status').textContent = '';
        document.dispatchEvent(new CustomEvent('repair-render', { detail: {repair:null, enabled:false} }));
      }
      el('refresh').hidden = false;
      if (error.status === 409 || action === 'callback') {
        el('notice').textContent += ' Refresh and review the latest state before continuing.';
        el('reply-form').hidden = el('phone').hidden = true;
      }
    } finally {
      lock(false);
      if (action === 'turn' && !el('reply-form').hidden) el('reply').focus({ preventScroll: true });
      if (csrf && data.cases.some(c => c.calling || (c.id===selected && c.room))) timer = setTimeout(() => run(), 2500);
    }
  }
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible' && csrf && !busy && !el('reply').value && data.cases.some(c=>c.id===selected&&(c.room||c.evidence?.status==='requested'))) run();
  });
  el('cases').onchange = event => render(data, event.target.value);
  el('refresh').onclick = () => run();
  el('start').onclick = () => run('start');
  el('consent').onchange = () => { el('callback').disabled = !el('consent').checked; };
  el('callback').onclick = () => {
    if (el('consent').checked && data.enabled) run('callback', { consent: true });
  };
  el('interrupt').onclick = () => run('interrupt');
  el('unavailable').onclick = () => run('unavailable');
  el('reply-form').onsubmit = event => {
    event.preventDefault();
    const text = el('reply').value.trim();
    if (text) run('turn', { text });
  };
  run();
})();
