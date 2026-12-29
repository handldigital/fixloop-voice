'use strict';
const el = id => document.getElementById(id);
const invite = new URLSearchParams(location.hash.slice(1)).get('join');
const participant = !!invite;
const id = new URLSearchParams(location.search).get('case');
if (location.hash) history.replaceState(null, '', location.pathname);
const endpoint = '/api/owner/supervision' + (participant ? '/guest' : '');
let csrf, room, token, peer, sender, mic, snapshot, pollTimer, connectTimer;
let finished = false, busy = false, sequence = 0;
const connected = () => peer?.connectionState === 'connected';

function showError(error) {
  el('error').textContent = error.message;
  el('error').hidden = false;
}

async function request(action, data = {}) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    credentials: participant ? 'omit' : 'same-origin',
    body: JSON.stringify({ action, room, token, ...data }),
    signal: AbortSignal.timeout(12000),
    keepalive: action === 'end'
  });
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error), { status: response.status });
  return body;
}

function releaseMic() {
  mic?.getTracks().forEach(track => track.stop());
  mic = null;
}
function finish(message, notify = true) {
  if (finished) return;
  finished = true;
  clearTimeout(pollTimer);
  clearTimeout(connectTimer);
  releaseMic();
  peer?.close();
  el('audio').srcObject = null;
  window.speechSynthesis?.cancel();
  el('link').value = '';
  el('live').hidden = true;
  el('intro').hidden = true;
  el('status').textContent = message;
  if (notify && (room || token)) request('end').catch(() => {});
}
function abort(error) {
  if (finished) return;
  showError(error);
  finish('Session stopped. Start a new room from the repair workspace.');
}
async function openMic() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false });
  if (finished) { stream.getTracks().forEach(track => track.stop()); return; }
  mic = stream;
  const track = mic.getAudioTracks()[0];
  track.onended = () => finish('Microphone disconnected. Session ended.');
  return track;
}
async function play() {
  if (!el('audio').srcObject) return;
  try {
    await el('audio').play();
    el('play').hidden = true;
  } catch { el('play').hidden = false; }
}
function newPeer() {
  // Host candidates only. No STUN, TURN, recording or cloud dictation.
  peer = new RTCPeerConnection({ iceServers: [] });
  peer.ontrack = ({ track }) => {
    el('audio').srcObject = new MediaStream([track]);
    play();
  };
  peer.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(peer.connectionState)) {
      finish('Audio session ended. Start a new room to reconnect.');
    } else if (connected()) {
      clearTimeout(connectTimer);
      render();
    }
  };
}
async function description(desc) {
  await peer.setLocalDescription(desc);
  if (peer.iceGatheringState !== 'complete') await new Promise(resolve => {
    const timeout = setTimeout(resolve, 3500);
    peer.onicegatheringstatechange = () => {
      if (peer.iceGatheringState === 'complete') { clearTimeout(timeout); resolve(); }
    };
  });
  if (!peer.localDescription?.sdp.includes('a=candidate:')) throw new Error('Local browser audio is unavailable.');
  return peer.localDescription.sdp;
}
function waitForAudio() {
  if (!connected()) connectTimer = setTimeout(() => finish('Could not connect audio. Open both profiles on this computer.'), 15000);
}
function localVoice() {
  return window.speechSynthesis?.getVoices().find(v => v.localService && /^en[-_]/i.test(v.lang));
}
function promptText() {
  const event = snapshot?.events.at(-1);
  return event?.speaker === 'agent' ? event.text : snapshot?.prompt || '';
}
function render() {
  if (!snapshot || finished) return;
  const { joined, human, role, requested } = snapshot;
  const assistant = !human && !requested;
  const ready = connected() && joined;
  el('badge').textContent = ready ? 'Live browser audio' : joined ? 'Connecting audio…' : 'Awaiting participant';
  el('badge').classList.toggle('connected', ready);
  const roles = {tenant: 'Tenant', plumber: 'Plumber', schedule: 'Plumber availability',
    booking: 'Tenant booking', work: 'Plumber update', update: 'Tenant update'};
  el('role').textContent = (roles[role] || role) + ' · Practice';
  el('invitation').hidden = participant || joined;
  if (joined) el('link').value = '';
  el('mode').textContent = !ready ? 'Waiting to connect' : requested ? 'Supervisor requested'
    : human ? 'Supervisor speaking' : 'Assistant active';
  el('mode').parentElement.classList.toggle('requested', requested);
  el('mic').textContent = participant
    ? 'Your microphone is on. The supervisor can hear you.'
    : human ? 'Your microphone is on. The assistant is paused.' : 'Listen only. Your microphone is off.';
  el('request').hidden = !ready || !participant || !assistant;
  el('request').disabled = busy;
  el('switch').hidden = participant || !ready;
  el('switch').textContent = human ? 'Resume assistant' : 'Take over';
  el('switch').disabled = busy;
  el('hint').textContent = requested
    ? (participant ? 'The assistant is paused. Wait for the supervisor to join.' : 'The participant asked for help. Take over to speak with them.')
    : human
    ? 'Talk directly. Voice is neither transcribed nor saved. The assistant will wait.'
    : participant ? 'Speak to the supervisor. Type and send replies to advance the assistant.'
    : 'Follow the participant’s sent replies here. Take over to pause the assistant and speak directly.';
  el('reply').hidden = !ready || !participant || !assistant;
  el('prompt').hidden = !snapshot.prompt;
  el('prompt').textContent = snapshot.prompt || '';
  el('send').disabled = busy;
  el('speak').hidden = !ready || !assistant || !localVoice() || !promptText();
  el('audio').muted = participant && !human;
}
function update(data) {
  if (finished) return;
  const last = data.events?.at(-1);
  if (data.done) {
    finish((last?.speaker === 'agent' ? last.text + ' ' : '') + 'This part of the rehearsal has ended.', false);
    return;
  }
  if (snapshot?.revision !== data.revision || data.human !== snapshot?.human || data.requested !== snapshot?.requested) {
    window.speechSynthesis?.cancel();
    el('text').value = '';
    el('events').replaceChildren(...data.events.map(event => {
      const line = document.createElement('p');
      line.className = event.speaker;
      const by = document.createElement('strong');
      by.textContent = { caller: 'Participant', agent: 'FixLoop', system: 'Activity' }[event.speaker];
      line.append(by, event.text);
      return line;
    }));
    el('events').scrollTop = el('events').scrollHeight;
  }
  snapshot = data;
  render();
}
async function poll() {
  if (finished) return;
  try {
    if (!busy) {
      const version = sequence;
      const data = await request('poll', { hasAnswer: !!peer.remoteDescription });
      if (!finished && sequence === version) {
        if (!participant && data.answer && !peer.remoteDescription) {
          await peer.setRemoteDescription({ type: 'answer', sdp: data.answer });
          waitForAudio();
        }
        update(data);
      }
    }
  } catch (error) {
    if (error.status === 403) return finish('Session ended. Start a new room to reconnect.', false);
    return abort(error);
  }
  if (!finished) pollTimer = setTimeout(poll, 750);
}
async function begin() {
  if (!el('consent').checked || busy || finished) return;
  busy = true;
  el('intro').hidden = true;
  el('status').textContent = 'Opening a private audio channel…';
  try {
    newPeer();
    if (participant) {
      const joined = await request('join', { invite, consent: true });
      token = joined.token;
      await peer.setRemoteDescription({ type: 'offer', sdp: joined.offer });
      const track = await openMic();
      if (!track || finished) return;
      peer.addTrack(track, mic);
      const answer = await description(await peer.createAnswer());
      update(await request('answer', { answer }));
      waitForAudio();
    } else {
      sender = peer.addTransceiver('audio', { direction: 'sendrecv' }).sender;
      const offer = await description(await peer.createOffer());
      const result = await request('create', { id, offer, consent: true });
      room = result.room;
      el('link').value = location.origin + location.pathname + '#join=' + result.invite;
      update(result);
    }
    if (finished) return;
    el('status').textContent = 'End the session at any time to stop sharing audio.';
    el('live').hidden = false;
    busy = false;
    poll();
  } catch (error) { abort(error); }
}
el('switch').onclick = async () => {
  if (busy || !connected() || participant || finished) return;
  busy = true;
  sequence++;
  render();
  try {
    if (snapshot.human) {
      releaseMic();
      await sender.replaceTrack(null);
      update(await request('resume', { revision: snapshot.revision }));
    } else {
      const track = await openMic();
      if (!track || finished) return;
      const data = await request('takeover', { revision: snapshot.revision });
      if (finished) return;
      await sender.replaceTrack(track);
      update(data);
    }
  } catch (error) {
    releaseMic();
    if (!snapshot.human && (error.status === 409 || error.name === 'NotAllowedError')) {
      el('status').textContent = error.status === 409 ? 'Check the latest reply, then take over again.' : 'Allow microphone access before taking over.';
    } else abort(error);
  } finally { busy = false; render(); }
};
async function sendReply(action) {
  const text = action === 'turn' ? el('text').value.trim() : undefined;
  if (text === '' || busy || finished || !connected() || !participant || snapshot.human || snapshot.requested) return;
  busy = true;
  sequence++;
  render();
  try { update(await request(action, { text, revision: snapshot.revision })); }
  catch (error) {
    if (error.status !== 409) return abort(error);
    el('text').value = '';
    el('status').textContent = 'The conversation changed. Review the latest prompt before replying.';
  } finally { busy = false; render(); }
}
el('request').onclick = () => sendReply('request');
el('reply').onsubmit = event => {
  event.preventDefault();
  sendReply('turn');
};
el('copy').onclick = async () => {
  try { await navigator.clipboard.writeText(el('link').value); el('copy').textContent = 'Copied'; }
  catch { el('link').select(); el('copy').textContent = 'Copy manually'; }
};
el('speak').onclick = () => {
  const voice = localVoice();
  if (!voice || finished || snapshot?.human || snapshot?.requested || !promptText()) return;
  window.speechSynthesis.cancel();
  const prompt = new SpeechSynthesisUtterance(promptText());
  prompt.voice = voice;
  window.speechSynthesis.speak(prompt);
};
window.speechSynthesis?.addEventListener('voiceschanged', render);
el('play').onclick = play;
el('leave').onclick = () => finish('Session ended. Microphones are off.');
window.addEventListener('pagehide', () => finish('Session ended.'));
el('consent').onchange = () => { el('start-room').disabled = !el('consent').checked; };
el('start-room').onclick = begin;
async function init() {
  el('back').hidden = participant;
  if (!window.RTCPeerConnection || !navigator.mediaDevices) throw new Error('Use a browser with microphone access on localhost.');
  if (!participant) {
    if (!id) throw new Error('Choose an active repair first.');
    const session = await fetch('/api/owner/session');
    if (!session.ok) throw new Error('Sign in to the owner workspace first.');
    csrf = (await session.json()).csrf;
  }
  el('status').textContent = 'Two browser profiles · One repair step';
  el('title').textContent = participant ? 'Join as the participant' : 'Listen in as a supervisor';
  el('intro-text').textContent = participant
    ? 'The supervisor can hear you live and may pause the assistant to talk to you. Only typed replies advance the assistant.'
    : 'Create a single-use invitation. Listen after the participant agrees. Take over to turn your microphone on and speak directly.';
  el('terms').textContent = participant
    ? 'I agree to share my microphone and sent replies with the supervisor.'
    : 'I agree to participate and share my microphone when I take over.';
  el('start-room').textContent = participant ? 'Join with microphone' : 'Create invitation';
  el('intro').hidden = false;
}
init().catch(abort);
