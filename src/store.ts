import { Evidence } from './evidence.js';
import { Supervision } from './supervision.js';
import { Repairs } from './repairs.js';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { Fault, initial, type State } from './domain.js';

import {Records,transaction,remote,type Database} from './records.js';
import type {Dynamo} from './dynamo.js';

type Session={
  id:string;token:string;state:string;call_id:string|null;ticket:string;owner:string|null;
  started:number|null;ended:number|null;invited:number;simulated:number;reviewer:string|null;
  context:string|null;context_seq:number|null;
};
export class Store {
  readonly supervision: Supervision;
  readonly evidence: Evidence;
  readonly repairs: Repairs;
  private db:Database;
  private sessions:Records<Session>;
  private requests:Records<{session:string;key:string;digest:string}>;
  private byCall=new Map<string,string>();
  constructor(path:string|Dynamo = ':memory:', private owner?: string) {
    this.db=typeof path==='string'?new DatabaseSync(path):path;
    this.sessions=new Records(this.db,'sessions',['id']);
    this.requests=new Records(this.db,'requests',['session','key']);
    if(!remote(this.db))this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, token TEXT NOT NULL, state TEXT NOT NULL,
        call_id TEXT UNIQUE, ticket TEXT, started INTEGER
      );
      CREATE TABLE IF NOT EXISTS requests (
        session TEXT, key TEXT, digest TEXT, PRIMARY KEY(session,key)
      );
    `);
    this.repairs=new Repairs(this.db);
    this.evidence=new Evidence(this.db);
    this.repairs.evidence=this.evidence;
    this.supervision=new Supervision(this.repairs);
    if(remote(this.db)){
      for(const row of this.sessions.all())if(row.call_id)this.byCall.set(row.call_id,row.id);
      return;
    }
    const columns = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map(x => x.name));
    for (const [key,type] of Object.entries({
      invited:'INTEGER', owner:'TEXT', ended:'INTEGER', reviewer:'TEXT', simulated:'INTEGER DEFAULT 0',
      context:'TEXT', context_seq:'INTEGER'
    })) {
      if (!columns.has(key)) this.db.exec('ALTER TABLE sessions ADD COLUMN ' + key + ' ' + type);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS owner_calls ON sessions(owner,started DESC,id DESC)');
  }
  flush(){return remote(this.db)?this.db.flush():Promise.resolve();}
  get healthy(){return !remote(this.db)||this.db.healthy;}
  close(){this.db.close();}
  create(call:string|null=null,simulated=false){
    const id=randomUUID();
    if(call&&this.byCall.has(call))throw new Fault('Duplicate call.',409);
    this.sessions.put({id,token:randomBytes(32).toString('hex'),state:JSON.stringify(initial(id)),
      call_id:call,ticket:randomUUID(),owner:call?this.owner??null:null,simulated:Number(simulated),
      started:null,ended:null,invited:Date.now(),reviewer:null,context:null,context_seq:null});
    if(call)this.byCall.set(call,id);
    return id;
  }
  private call(call:string){
    if(!remote(this.db))return this.db.prepare('SELECT * FROM sessions WHERE call_id=?').get(call) as Session|undefined;
    const id=this.byCall.get(call);
    return id?this.sessions.get(id):undefined;
  }
  invite(call:string){
    const prior=this.call(call);
    if(prior)return prior.ticket;
    return this.sessions.get(this.create(call))!.ticket;
  }
  connect(call:string,ticket:string){
    const row=this.call(call),now=Date.now();
    if(!row||row.ticket!==ticket||!(row.invited>now-120000||(row.ended??0)>now-60000))
      throw new Fault('Invalid setup.',403);
    this.sessions.put({...row,started:row.started??now,ended:null});
    return row.id;
  }
  endCall(id:string){
    const row=this.sessions.get(id);
    if(row?.started!=null&&row.ended===null)this.sessions.put({...row,ended:Date.now()});
  }
  recoverCalls(){
    for(const row of this.sessions.all())if(row.started!=null&&row.ended===null)this.endCall(row.id);
  }
  queue(owner:string,before?:string|null){
    const cursor=before?.match(/^(\d{1,15})_([a-f0-9-]{36})$/);
    if(before&&!cursor)throw new Fault('Invalid page.');
    const records=this.sessions.all().filter(row=>row.owner===owner&&row.started!==null&&
      (!cursor||row.started<Number(cursor[1])||(row.started===Number(cursor[1])&&row.id<cursor[2]!)))
      .sort((a,b)=>b.started!-a.started!||b.id.localeCompare(a.id)).slice(0,31);
    const last=records[29];
    return {
      calls:records.slice(0,30).map(row=>{
        const state:State=JSON.parse(row.state);
        return {id:row.id,repair:state.repair,amountCents:state.amountCents,status:state.status,version:state.version,
          originalCents:state.events.find(event=>event.type==='quoted')?.amountCents??null,
          simulated:!!row.simulated,startedAt:iso(row.started),endedAt:iso(row.ended)};
      }),
      next:records.length>30&&last?last.started+'_'+last.id:null
    };
  }
  owned(owner:string,id:string){
    const row=this.sessions.get(id);
    if(!row||row.owner!==owner||row.started===null)throw new Fault('Call unavailable.',404);
    const state=JSON.parse(row.state) as State;
    const confirmed=state.events.findLast(e=>e.type==='confirmed');
    return {state,startedAt:iso(row.started),endedAt:iso(row.ended),reviewer:row.reviewer,
      simulated:!!row.simulated,context:confirmed&&confirmed.seq===row.context_seq&&confirmed.version===state.version?row.context:null};
  }
  setContext(id:string,seq:number,context:string){
    const row=this.sessions.get(id);
    if(row&&(row.context_seq===null||row.context_seq<seq))this.sessions.put({...row,context,context_seq:seq});
  }
  latest(){
    return this.sessions.all().reverse().filter(r=>r.started!==null).sort((a,b)=>b.started!-a.started!)[0]?.id;
  }
  read(id:string,live?:boolean){
    const row=this.sessions.get(id);
    if(!row||(live!==undefined&&live!==!!row.call_id))throw new Fault('Session unavailable.',404);
    return {state:JSON.parse(row.state) as State,ownerToken:row.token};
  }
  request(id: string, key: string, payload: unknown) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(key)) throw new Fault('Invalid request ID.');
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const prev = this.requests.get(id,key);
    if (prev && prev.digest !== digest) throw new Fault('Request ID already used.', 409);
    return { duplicate: !!prev, digest };
  }
  apply(id: string, key: string, payload: unknown, change: (s: State) => void, reviewer?:string) {
    return transaction(this.db,()=>{
      const {duplicate,digest}=this.request(id,key,payload);
      if(!duplicate){
        const row=this.sessions.get(id);
        if(!row||(reviewer&&(row.owner!==reviewer||row.started===null)))throw new Fault('Call unavailable.',404);
        const state:State=JSON.parse(row.state);
        change(state);
        if(state.events.length>500)throw new Fault('Session limit reached.',429);
        this.sessions.put({...row,state:JSON.stringify(state),reviewer:reviewer??row.reviewer});
        this.requests.put({session:id,key,digest});
      }
      return this.read(id);
    });
  }
}
function iso(time:unknown){return typeof time==='number'?new Date(time).toISOString():null;}
