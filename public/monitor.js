(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const status = message => { el('status').textContent = message; };
  const alert = message => { el('notice').textContent = message; el('notice').hidden = !message; };
  let csrf, enabled = false, calls = [], timer, stopped = false;
  let device, identity, registered = false, registering = false;
  let session, handoff, invite, talking = false;

  async function api(payload) {
    const res = await fetch('/api/owner/monitor', {
      credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000),
      ...(payload ? {method:'POST', headers:{'Content-Type':'application/json', 'X-CSRF-Token':csrf},
        body:JSON.stringify(payload)} : {})
    });
    if (res.status === 401 || res.status === 403) {
      shutdown();
      throw new Error('Sign in again to supervise calls.');
    }
    if (!res.ok) throw new Error('Supervision unavailable. Refresh and check the call status.');
    return res.json();
  }

  // G.711 mu-law at 8 kHz. Each direction has a separate playout clock,
  // so overlapping speech is mixed rather than played back in sequence.
  const samples = Float32Array.from({length:256}, (_, byte) => {
    const u = (~byte) & 255;
    const value = (((u & 15) * 8 + 132) << ((u >> 4) & 7)) - 132;
    return (u & 128 ? -value : value) / 32768;
  });
  function play(room, data) {
    const {track, payload} = JSON.parse(data);
    if (!['inbound','outbound'].includes(track) || typeof payload !== 'string' || !payload.length || payload.length > 11000) return;
    const bytes = atob(payload);
    const ctx = room.audio;
    if (!bytes.length || ctx.state !== 'running') return;
    const next = Math.max(ctx.currentTime + 0.025, room.clock[track] || 0);
    if (next > ctx.currentTime + 0.4) return;
    const buffer = ctx.createBuffer(1, bytes.length, 8000);
    const out = buffer.getChannelData(0);
    for (let i=0; i<bytes.length; i++) out[i] = samples[bytes.charCodeAt(i)] * 0.5;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start(next);
    room.clock[track] = next + buffer.duration;
    if (!room.connected) {
      room.connected = true;
      status('Listening to ' + room.speakingAs + ' · Microphone off');
      render();
    }
  }
  function render() {
    el('device').textContent = registered ? 'Ready for handoff' : registering ? 'Registering…' : 'Browser offline';
    el('register').hidden = !!device;
    el('register').disabled = !enabled || registering || !window.Twilio?.Device;
    el('unregister').hidden = !device;
    el('unregister').disabled = !!handoff;
    el('stop').hidden = !session || !!handoff;
    el('transfer').hidden = !session?.connected || !registered || !!handoff;
    el('ring').hidden = !invite || invite.accepting || !handoff?.confirmed;
    el('mute').hidden = !talking;
    el('hangup').hidden = !talking;
    if (el('transfer').hidden) el('confirm').hidden = true;
    if (session || handoff) {
      el('calls').replaceChildren();
      return;
    }
    const available = calls.filter(c => c.phase === 'available' || c.phase === 'listening');
    status(!enabled ? 'Call monitoring is disabled.' : !available.length ? 'No consented callbacks right now.' : 'Select a participant to listen.');
    el('calls').replaceChildren(...available.map(call => {
      const row = document.createElement('div');
      row.className = 'bar';
      const name = document.createElement('strong');
      name.textContent = call.speakingAs + ' · ' + call.id.slice(-6);
      const button = document.createElement('button');
      button.textContent = call.phase === 'available' ? 'Listen live' : 'Already monitored';
      button.className = 'primary';
      button.disabled = !enabled || call.phase !== 'available';
      button.onclick = () => listen(call);
      row.append(name, button);
      return row;
    }));
  }
  function stopListening() {
    const previous = session;
    session = null;
    previous?.socket?.close();
    previous?.audio?.close().catch(() => {});
    render();
  }
  async function listen(call) {
    if (session || handoff || !enabled) return;
    alert('');
    const room = session = { id: call.id, speakingAs:call.speakingAs, clock: {} };
    status('Connecting to ' + call.speakingAs + '…');
    render();
    try {
      room.audio = new AudioContext();
      await room.audio.resume();
      if (session !== room) return;
      const {ticket} = await api({action:'listen',id:call.id});
      if (session !== room) return;
      const url = new URL('/owner/listen', location.origin);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('ticket', ticket);
      const ws = room.socket = new WebSocket(url);
      ws.onopen = () => {
        if (session !== room) return;
        status('Waiting for live audio…');
      };
      ws.onmessage = ({data}) => {
        if (session !== room) return;
        try { play(room, data); } catch { stopListening(); alert('Audio interrupted. Check the call before reconnecting.'); }
      };
      ws.onclose = () => { if (session === room) stopListening(); };
    } catch {
      if (session === room) { stopListening(); alert('Cannot listen to this call. Check audio permissions and refresh.'); }
    }
  }
  function finishHandoff() {
    clearTimeout(handoff?.timeout);
    handoff = null;
    invite = null;
    talking = false;
    el('mute').textContent = 'Mute';
    stopListening();
  }
  function unregister() {
    const old = device;
    device = null;
    registered = registering = false;
    identity = null;
    if (handoff) finishHandoff();
    old?.destroy();
    render();
  }
  function incoming(call) {
    const transfer = handoff;
    if (!transfer || invite || call.customParameters?.get('monitorId') !== transfer.id) {
      call.reject();
      return;
    }
    invite = {call, accepting:false};
    const end = () => { if (invite?.call === call) finishHandoff(); };
    for (const event of ['cancel','disconnect','reject','error']) call.on(event, end);
    call.on('accept', () => {
      if (invite?.call !== call || !invite.accepting) return;
      clearTimeout(transfer.timeout);
      talking = true;
      status('Speaking with participant · Microphone on');
      render();
    });
    if (transfer.confirmed) status('Incoming handoff. Accept to speak with the participant.');
    render();
  }
  async function register() {
    if (!enabled || registering || device) return;
    registering = true;
    alert('');
    render();
    try {
      const result = await api({action:'register'});
      if (!enabled || stopped || !registering) return;
      identity = result.identity;
      // Override the SDK's default remote notification files with local silence.
      const silence = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
      const names = ['incoming','outgoing','disconnect', ...Array.from('0123456789sh', digit => 'dtmf'+digit)];
      const current = device = new window.Twilio.Device(result.token, {
        logLevel: 'error', closeProtection: true,
        sounds: Object.fromEntries(names.map(name => [name, silence]))
      });
      current.audio?.incoming(false);
      current.audio?.outgoing(false);
      current.audio?.disconnect(false);
      current.on('incoming', call => current === device ? incoming(call) : call.reject());
      current.on('registered', () => {
        if (device !== current) return;
        registering = false;
        registered = true;
        render();
      });
      const lost = () => {
        if (device !== current) return;
        registered = false;
        if (!talking) unregister();
        alert('Voice registration interrupted. Register again before a new handoff.');
      };
      current.on('tokenWillExpire', () => {
        if (device === current && !handoff) lost();
      });
      current.on('unregistered', lost);
      current.on('error', lost);
      await current.register();
    } catch {
      unregister();
      alert('Browser registration failed. Check the voice configuration and try again.');
    }
  }
  async function requestTransfer() {
    if (!registered || !session?.connected || handoff || el('confirm').hidden) return;
    const transfer = handoff = {id: session.id};
    render();
    status('Requesting handoff. Keep this tab open.');
    try {
      const result = await api({action:'takeover', id:transfer.id, identity});
      if (handoff !== transfer) return;
      if (!result.ok) throw new Error('Transfer unsuccessful.');
      transfer.confirmed = true;
      stopListening();
      status(invite ? 'Incoming handoff. Accept to speak with the participant.' : 'Waiting for the transferred call…');
      if (!talking) transfer.timeout = setTimeout(() => {
        if (handoff !== transfer) return;
        if (invite?.accepting) invite.call.disconnect();
        else invite?.call.reject();
        finishHandoff();
        alert('Transfer timed out. Check the repair before taking further action.');
      }, 45000);
    } catch {
      if (handoff !== transfer) return;
      invite?.call.reject();
      finishHandoff();
      alert('Transfer could not be confirmed. Check the repair before retrying.');
    }
  }
  async function refresh() {
    clearTimeout(timer);
    if (stopped || !csrf || el('refresh').disabled) return;
    el('refresh').disabled = true;
    try {
      const result = await api();
      if (stopped) return;
      enabled = !!result.enabled;
      calls = result.calls || [];
      if (!enabled) { unregister(); stopListening(); }
      if (session && !handoff && !calls.some(c => c.id === session.id && ['available','listening'].includes(c.phase))) stopListening();
      render();
    } catch (error) {
      alert(error.message);
    } finally {
      el('refresh').disabled = stopped;
      if (!stopped) timer = setTimeout(refresh, 3000);
    }
  }
  function shutdown() {
    stopped = true;
    enabled = false;
    clearTimeout(timer);
    unregister();
    stopListening();
  }
  el('refresh').onclick = refresh;
  el('register').onclick = register;
  el('unregister').onclick = unregister;
  el('stop').onclick = stopListening;
  el('transfer').onclick = () => { el('confirm').hidden = false; el('request').focus(); };
  el('cancel').onclick = () => { el('confirm').hidden = true; };
  el('request').onclick = requestTransfer;
  el('accept').onclick = () => {
    if (!invite || invite.accepting || !handoff?.confirmed) return;
    invite.accepting = true;
    stopListening();
    status('Connecting your microphone…');
    try { invite.call.accept(); }
    catch { unregister(); alert('Could not open your microphone.'); }
  };
  el('reject').onclick = () => { invite?.call.reject(); finishHandoff(); };
  el('hangup').onclick = () => { invite?.call.disconnect(); finishHandoff(); };
  el('mute').onclick = () => {
    if (!talking || !invite) return;
    const muted = !invite.call.isMuted();
    invite.call.mute(muted);
    el('mute').textContent = muted ? 'Unmute' : 'Mute';
    status(muted ? 'Microphone muted' : 'Speaking with participant · Microphone on');
  };
  window.addEventListener('pagehide', shutdown);
  fetch('/api/owner/session', {cache:'no-store'}).then(async res => {
    if (!res.ok) throw new Error();
    csrf = (await res.json()).csrf;
    await refresh();
  }).catch(() => { shutdown(); alert('Sign in to the owner workspace to continue.'); });
})();
