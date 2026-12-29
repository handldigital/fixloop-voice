import { randomBytes } from 'node:crypto';
import { greetingFor } from './coordinator.js';
import { Fault } from './domain.js';
import type { Repairs } from './repairs.js';

type Repair = ReturnType<Repairs['list']>['cases'][number];
type Room = {
  key: string; owner: string; id: string; role: Repair['state']['role']; first: number;
  invite?: string; guest?: string; offer: string; answer?: string;
  expires: number; operatorAt: number; guestAt: number; mode: 'assistant' | 'requested' | 'human'; pending?: symbol;
};
type Command = Record<string, unknown>;

const secret = () => randomBytes(32).toString('base64url');
const expired = () => new Fault('Room closed or invitation expired. Ask for a new link.', 403);
const conflict = () => new Fault('Room changed. Check the latest prompt before trying again.', 409);
function command(value: unknown): Command {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Fault('Expected a room command.');
  return value as Command;
}
function audioSdp(value: unknown) {
  if (typeof value !== 'string' || value.length > 12000 || !value.startsWith('v=0') ||
      value.match(/^m=/gm)?.length !== 1 || !/^m=audio /m.test(value) ||
      !/^a=fingerprint:sha-256 /im.test(value)) throw new Fault('Expected one secure audio channel.');
  return value;
}

// Single-process local rehearsal only. Audio goes directly between peers.
// Invites, signaling and guest credentials are deliberately not persisted.
export class Supervision {
  private rooms = new Map<string, Room>();
  constructor(private repairs: Repairs, private now = Date.now) {}

  private sweep() {
    const now = this.now();
    for (const room of this.rooms.values()) {
      if (now >= room.expires || now - room.operatorAt >= 30_000 ||
          (room.guest && now - room.guestAt >= 30_000)) this.rooms.delete(room.key);
    }
  }

  private find(owner: string, id: string) {
    this.sweep();
    return [...this.rooms.values()].find(r => r.owner === owner && r.id === id);
  }

  active(owner: string, id: string) { return !!this.find(owner, id); }
  human(owner: string, id: string) { return this.find(owner, id)?.mode === 'human'; }
  closeAll(owner: string) {
    for (const r of this.rooms.values()) if (r.owner === owner) this.rooms.delete(r.key);
  }

  private repair(owner: string, id: string) {
    const record = this.repairs.list(owner).cases.find(c => c.id === id);
    if (!record || record.calling || record.state.status !== 'active') throw conflict();
    if (record.state.role === 'owner') throw new Fault('Owner decisions require the signed-in workspace.', 403);
    return record;
  }

  private current(room: Room) {
    const c = this.repair(room.owner, room.id);
    if (room.role !== c.state.role) throw expired();
    return c;
  }

  private view(room: Room, c: Repair) {
    const done = c.state.role !== room.role || c.state.status !== 'active';
    if (done) this.rooms.delete(room.key);
    return {
      role: room.role, revision: c.revision, joined: !!room.answer, human: room.mode === 'human', done,
      requested: room.mode === 'requested',
      prompt: !done && room.mode === 'assistant' && c.events.at(-1)?.speaker !== 'agent'
        ? greetingFor(c.state) : undefined,
      events: c.events.slice(room.first).filter(e => e.role === room.role).map(({speaker, text}) => ({speaker, text}))
    };
  }

  async owner(owner: string, value: unknown) {
    this.sweep();
    const input = command(value);
    if (input.action === 'create') {
      if (typeof input.id !== 'string' || input.consent !== true) throw new Fault('Select a repair and agree to participate.');
      const c = this.repair(owner, input.id);
      if (this.active(owner, c.id)) throw new Fault('A room is already open for this repair.', 409);
      if (this.rooms.size >= 10) throw new Fault('Close unused rooms before creating another.', 429);
      const now = this.now();
      const room: Room = {
        key: secret(), owner, id: c.id, role: c.state.role, first: Math.max(0, c.events.length - 1),
        invite: secret(), offer: audioSdp(input.offer), mode: 'assistant',
        expires: now + 600_000, operatorAt: now, guestAt: now
      };
      this.rooms.set(room.key, room);
      return { room: room.key, invite: room.invite, ...this.view(room, c) };
    }
    const room = typeof input.room === 'string' ? this.rooms.get(input.room) : undefined;
    if (!room || room.owner !== owner) throw expired();
    if (input.action === 'end') return this.end(room);
    room.operatorAt = this.now();
    const c = this.current(room);
    if (input.action === 'poll') return { answer: input.hasAnswer === true ? undefined : room.answer, ...this.view(room, c) };
    if (!room.answer || input.revision !== c.revision) throw conflict();
    if (input.action === 'resume' && room.mode === 'human' && !room.pending) {
      room.mode = 'assistant';
      return this.view(room, c);
    }
    if (input.action !== 'takeover' || room.mode === 'human') throw conflict();
    if (room.mode === 'requested') {
      if (room.pending) throw conflict();
      room.mode = 'human';
      return this.view(room, c);
    }
    // Invalidate any quote readback before a person speaks. A bare "yes"
    // cannot confirm a number that changed during the handoff.
    room.mode = 'human';
    return this.advance(room, c, 'interrupt');
  }

  async guest(value: unknown) {
    this.sweep();
    const input = command(value);
    if (input.action === 'join') {
      if (input.consent !== true || typeof input.invite !== 'string') throw expired();
      const room = [...this.rooms.values()].find(r => r.invite === input.invite);
      if (!room) throw expired();
      const c = this.current(room);
      delete room.invite;
      room.guest = secret();
      room.guestAt = this.now();
      return { token: room.guest, offer: room.offer, ...this.view(room, c) };
    }
    if (typeof input.token !== 'string') throw expired();
    const room = [...this.rooms.values()].find(r => r.guest === input.token);
    if (!room) throw expired();
    if (input.action === 'end') return this.end(room);
    room.guestAt = this.now();
    const c = this.current(room);
    if (input.action === 'answer' && !room.answer) room.answer = audioSdp(input.answer);
    else if (input.action === 'turn' || input.action === 'request') {
      if (!room.answer || room.mode !== 'assistant' || input.revision !== c.revision) throw conflict();
      if (input.action === 'request') {
        room.mode = 'requested';
        return this.advance(room, c, 'interrupt');
      }
      if (room.pending) throw conflict();
      if (typeof input.text !== 'string') throw new Fault('Expected a short reply.');
      return this.advance(room, c, 'turn', input.text);
    } else if (input.action !== 'poll') throw new Fault('Invalid room action.');
    return this.view(room, c);
  }

  private end(room: Room) {
    this.rooms.delete(room.key);
    return { done: true };
  }

  private async advance(room: Room, c: Repair, action: 'turn' | 'interrupt', text?: string) {
    const turn = Symbol();
    room.pending = turn;
    const stillActive = () => {
      this.sweep();
      return this.rooms.has(room.key) && room.pending === turn;
    };
    try {
      const result = await this.repairs.action(room.owner, { action, id: c.id, revision: c.revision, text }, stillActive);
      const current = result.cases.find(r => r.id === room.id);
      if (!current || !stillActive()) throw conflict();
      return this.view(room, current);
    } catch (error) {
      if (action === 'interrupt') this.rooms.delete(room.key);
      throw error;
    } finally {
      if (room.pending === turn) delete room.pending;
    }
  }
}
