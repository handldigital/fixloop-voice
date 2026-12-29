import { randomBytes, randomUUID } from 'node:crypto';
import twilio from 'twilio';
import { WebSocket } from 'ws';
import { AudioRelay } from './audio.js';
import { Fault } from './domain.js';

type Grant = { identity: string; expires: number; issued: number[] };
type Phase = 'available' | 'listening' | 'transferring' | 'complete';
type Monitored = {
  id: string; sid: string; speakingAs: string; expires: number;
  end?: () => void; complete?: boolean;
  invite?: { session: string; ticket: string; expires: number };
  listener?: { session: string; ws: WebSocket };
  transfer?: { session: string; identity: string };
};
const denied = () => new Fault('Monitor access denied.', 403);
const unavailable = () => new Fault('Call unavailable. Refresh the monitor.', 409);
const ttl = 300;

// Single-process, opt-in repair rehearsals only. A browser identity is a
// short-lived server-generated destination, never a phone number or user input.
export class Monitor {
  readonly audio = new AudioRelay();
  private calls = new Map<string, Monitored>();
  private grants = new Map<string, Grant>();

  constructor(private account: string, private keySid: string, private keySecret: string,
              private owner: string, private denyAppSid?: string) {
    if (!/^AC[\da-f]{32}$/i.test(account) || !/^SK[\da-f]{32}$/i.test(keySid) || !owner || !keySecret ||
        (denyAppSid !== undefined && !/^AP[\da-f]{32}$/i.test(denyAppSid)))
      throw new Error('Invalid voice monitor configuration.');
  }

  private sweep() {
    const now = Date.now();
    for (const [session, grant] of this.grants) if (grant.expires <= now) this.grants.delete(session);
    for (const [ticket, c] of this.calls) {
      if (c.invite && c.invite.expires <= now) delete c.invite;
      if (c.expires <= now) {
        this.audio.close(c.id);
        this.calls.delete(ticket);
      }
    }
  }

  begin(ticket: string, sid: string, speakingAs: string) {
    this.sweep();
    if (speakingAs !== 'tenant' && speakingAs !== 'plumber') throw denied();
    if (!ticket || !/^CA[\da-f]{32}$/i.test(sid) || this.calls.has(ticket) ||
        [...this.calls.values()].some(c => c.sid === sid)) throw unavailable();
    if (this.calls.size >= 64) throw new Fault('Monitor capacity reached.', 429);
    const id = randomUUID();
    this.audio.register(id, sid, this.account);
    this.calls.set(ticket, { id, sid, speakingAs, expires: Date.now() + 240_000 });
    return id;
  }

  bind(ticket: string, sid: string, end: () => void) {
    this.sweep();
    const c = this.calls.get(ticket);
    if (!c || c.sid !== sid || c.end || c.complete || c.transfer) throw unavailable();
    c.end = end;
  }

  finish(ticket: string) {
    const c = this.calls.get(ticket);
    if (!c) return;
    this.audio.close(c.id);
    delete c.invite;
    delete c.listener;
    delete c.end;
    if (!c.transfer) c.complete = true;
    c.expires = Math.min(c.expires, Date.now() + 15_000);
  }

  // The signed Connect action can race the relay's close event. Both orders
  // are valid. Consume a transfer once, even when the webhook is retried.
  handoff(ticket: string, sid: string) {
    this.sweep();
    const c = this.calls.get(ticket);
    if (!c?.transfer || c.sid !== sid) return null;
    const { session, identity } = c.transfer;
    delete c.transfer;
    this.finish(ticket);
    return this.grants.get(session)?.identity === identity ? { identity, id: c.id } : null;
  }

  status(user: string) {
    if (user !== this.owner) throw denied();
    this.sweep();
    const calls = [...this.calls.values()].map<{ id:string; speakingAs:string; phase: Phase }>(c => ({
      id: c.id, speakingAs: c.speakingAs,
      phase: c.complete ? 'complete' : c.transfer ? 'transferring' :
        this.audio.listening(c.id) ? 'listening' : 'available'
    }));
    return { enabled: true, calls };
  }

  command(user: string, session: string, data: unknown) {
    if (user !== this.owner || !session) throw denied();
    this.sweep();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Fault('Invalid monitor command.');
    const { action, id, identity } = data as Record<string, unknown>;
    if (action === 'register') {
      const previous = this.grants.get(session);
      const issued = previous?.issued.filter(at => at > Date.now() - 60_000) ?? [];
      if ((!previous && this.grants.size >= 50) || issued.length >= 6) throw new Fault('Too many voice registrations.', 429);
      if ([...this.calls.values()].some(call => call.transfer?.session === session)) throw unavailable();
      const name = 'fixloop_' + randomBytes(18).toString('hex');
      const jwt = new twilio.jwt.AccessToken(this.account, this.keySid, this.keySecret, { identity: name, ttl });
      // If required by the SDK, the configured TwiML application must reject
      // ALL outgoing calls. No app SID or routing parameter comes from a browser.
      jwt.addGrant(new twilio.jwt.AccessToken.VoiceGrant({ incomingAllow: true, outgoingApplicationSid: this.denyAppSid }));
      const token = jwt.toJwt();
      this.grants.set(session, { identity: name, expires: Date.now() + ttl * 1000, issued:[...issued,Date.now()] });
      return { token, identity: name };
    }
    const item = [...this.calls.entries()].find(([,call]) => call.id === id);
    if (!item) throw unavailable();
    const [repairTicket, c] = item;
    if (c.transfer || c.complete) throw unavailable();
    if (action === 'listen') {
      if (c.listener || c.invite) throw unavailable();
      const ticket = randomBytes(32).toString('base64url');
      c.invite = { session, ticket, expires: Date.now() + 10_000 };
      return { ticket };
    }
    if (action !== 'takeover') throw new Fault('Invalid monitor command.');
    const grant = this.grants.get(session);
    if (!grant || grant.identity !== identity || c.listener?.session !== session) throw denied();
    if (!c.end || c.listener.ws.readyState !== WebSocket.OPEN || !this.audio.listening(c.id) ||
        grant.expires - Date.now() < 30_000) throw unavailable();
    c.transfer = { session, identity: grant.identity };
    c.expires = Math.min(c.expires, Date.now() + 15_000);
    try { c.end(); }
    catch {
      delete c.transfer;
      this.finish(repairTicket);
      throw unavailable();
    }
    return { ok: true };
  }

  subscribe(ws: WebSocket, ticket: string, session: string) {
    this.sweep();
    const c = [...this.calls.values()].find(call => call.invite?.ticket === ticket);
    if (!session || !c?.invite || c.invite.session !== session || c.listener || c.transfer || c.complete) throw denied();
    delete c.invite;
    c.listener = { session, ws };
    ws.once('close', () => { if (c.listener?.ws === ws) delete c.listener; });
    this.audio.subscribe(c.id, ws);
  }

  logout(session: string) {
    this.grants.delete(session);
    for (const [ticket, c] of this.calls) {
      if (c.invite?.session === session) delete c.invite;
      if (c.listener?.session === session) {
        c.listener.ws.close(1000);
        delete c.listener;
      }
      if (c.transfer?.session === session) {
        delete c.transfer;
        this.finish(ticket);
      }
    }
  }
}
