import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { Fault, initial, type State } from './domain.js';

export class Store {
  private db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, token TEXT NOT NULL, state TEXT NOT NULL,
        call_id TEXT UNIQUE, ticket TEXT, started INTEGER
      );
      CREATE TABLE IF NOT EXISTS requests (
        session TEXT, key TEXT, digest TEXT, PRIMARY KEY(session,key)
      );
    `);
  }
  close() { this.db.close(); }
  create(call: string | null = null) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,NULL)').run(
      id, randomBytes(32).toString('hex'), JSON.stringify(initial(id)), call, randomUUID());
    return id;
  }
  invite(call: string) {
    const lookup = () => this.db.prepare('SELECT ticket FROM sessions WHERE call_id=?').get(call);
    if (!lookup()) this.create(call);
    return lookup()!.ticket as string;
  }
  connect(call: string, ticket: string) {
    const row = this.db.prepare('UPDATE sessions SET started=coalesce(started,?) WHERE call_id=? AND ticket=? RETURNING id')
      .get(Date.now(), call, ticket);
    if (!row) throw new Fault('Invalid setup.', 403);
    return row.id as string;
  }
  latest() {
    return this.db.prepare('SELECT id FROM sessions WHERE started IS NOT NULL ORDER BY started DESC, rowid DESC LIMIT 1').get()?.id as string | undefined;
  }
  read(id: string, live?: boolean) {
    const row = this.db.prepare('SELECT state, token, call_id FROM sessions WHERE id=?').get(id);
    if (!row || (live !== undefined && live !== !!row.call_id)) throw new Fault('Session unavailable.', 404);
    return { state: JSON.parse(row.state as string) as State, ownerToken: row.token as string };
  }
  request(id: string, key: string, payload: unknown) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(key)) throw new Fault('Invalid request ID.');
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const prev = this.db.prepare('SELECT digest FROM requests WHERE session=? AND key=?').get(id,key);
    if (prev && prev.digest !== digest) throw new Fault('Request ID already used.', 409);
    return { duplicate: !!prev, digest };
  }
  apply(id: string, key: string, payload: unknown, change: (s: State) => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const { duplicate, digest } = this.request(id,key,payload);
      if (!duplicate) {
        const { state } = this.read(id);
        change(state);
        if (state.events.length > 500) throw new Fault('Session limit reached.', 429);
        this.db.prepare('UPDATE sessions SET state=? WHERE id=?').run(JSON.stringify(state), id);
        this.db.prepare('INSERT INTO requests VALUES(?,?,?)').run(id, key, digest);
      }
      this.db.exec('COMMIT');
      return this.read(id);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
