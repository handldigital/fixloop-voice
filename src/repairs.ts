import {guidedReply,suggestion,verifiedPrice,type Proposer} from './proposals.js';
import { randomInt, randomUUID, createHash } from 'node:crypto';
import {Records,transaction,remote,type Database} from './records.js';
import type { Monitor } from './monitor.js';
import type { Evidence } from './evidence.js';
import { Fault, parse } from './domain.js';
import { greetingFor, interruptCase, speak, startCase, unavailable, type Case, type Role } from './coordinator.js';

type Event = {role: Role; speaker:'agent'|'caller'|'system'; text:string; at:number};
type RecordSet = {id:string; revision:number; state:Case; events:Event[]; calling:boolean};
type Row = {owner:string; id:string; revision:number; data:string; lease:string|null};
type Leg = {ticket:string; owner:string; repair:string; role:Role; sid:string|null; phase:string; created:number;expires:number; pin:string|null};
export type Dial = (to:string, ticket:string,monitored:boolean)=>Promise<string>;
const hash = (key:string,pin:string)=> createHash('sha256').update(key+pin).digest('hex');
const conflict = () => new Fault('This repair changed. Refresh before continuing.',409);
const invalid = () => new Fault('Invalid call session.',403);
const entry = (role:Role,speaker:Event['speaker'],text:string):Event=>({role,speaker,text,at:Date.now()});

const contactRole:Record<Role,string>={tenant:'tenant',plumber:'plumber',owner:'owner',schedule:'plumber',booking:'tenant',work:'plumber',update:'tenant'};
// A single operator rehearses all roles. No API or model can supply a phone number.
export class Repairs {
  monitor?:Monitor;
  evidence?:Evidence;
  private dial?:Dial;
  // A process restart may change the consent prompt, so never upgrade a leg
  // created without the specific monitoring announcement.
  private announced=new Set<string>();
  private checkingPrice=new Set<string>();
  propose?:Proposer;
  classify?: (text:string)=>Promise<boolean>;
  intent?: (text:string)=>Promise<string>;
  private cases:Records<Row>;
  private legs:Records<Leg>;
  private destination?:string;
  constructor(private db:Database) {
    this.cases=new Records(db,'repairs',['id']);
    this.legs=new Records(db,'repair_legs',['ticket']);
    if(remote(db))return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS repairs (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, lease TEXT
      );
      CREATE INDEX IF NOT EXISTS by_operator ON repairs(owner);
      CREATE TABLE IF NOT EXISTS repair_directory (
        property TEXT PRIMARY KEY, unit TEXT NOT NULL, vendor TEXT NOT NULL,
        trade TEXT NOT NULL, authorized INTEGER NOT NULL CHECK(authorized IN (0,1))
      );
      INSERT OR IGNORE INTO repair_directory VALUES('practice','Unit 4B','Cedar Plumbing','plumbing',1);
      CREATE TABLE IF NOT EXISTS repair_contacts (role TEXT PRIMARY KEY, destination TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS repair_legs (
        ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, repair TEXT NOT NULL, role TEXT NOT NULL,
        sid TEXT UNIQUE, phase TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, pin TEXT
      );
      CREATE INDEX IF NOT EXISTS by_start ON repair_legs(created);
      DELETE FROM repair_contacts;
    `);
  }
  enable(destination:string,dial:Dial) {
    if(!/^\+91[6-9]\d{9}$/.test(destination)) throw new Error('Expected a consented Indian test mobile.');
    this.destination=destination;
    this.dial=dial;
  }
  flush(){return remote(this.db)?this.db.flush():Promise.resolve();}
  activeLegs(){
    const now=Date.now();
    return this.legs.all().filter(l=>l.phase!=='closed'&&l.expires>now).length;
  }
  private transaction<T>(run:()=>T){return transaction(this.db,run);}
  private unpack(row:Row):RecordSet {
    return {...JSON.parse(row.data),revision:row.revision,id:row.id,calling:!!row.lease};
  }
  private read(owner:string,id:string,lease:string|null=null) {
    const row=this.cases.get(id);
    if(!row||row.owner!==owner) throw new Fault('Unknown repair.',404);
    if(row.lease!==lease) throw conflict();
    return this.unpack(row);
  }
  private save(c:RecordSet,lease:string|null=null) {
    const data=JSON.stringify({state:c.state,events:c.events});
    this.transaction(()=>{
      const row=this.cases.get(c.id);
      if(!row||row.revision!==c.revision)throw conflict();
      this.cases.put({...row,data,revision:row.revision+1,lease});
    });
  }
  private expire(){
    for(const leg of this.legs.all())if(leg.phase!=='closed'&&leg.expires<=Date.now())this.end(leg.ticket);
  }
  private directory(){
    if(remote(this.db))return {unit:'Unit 4B',vendor:'Cedar Plumbing'};
    return this.db.prepare("SELECT unit,vendor FROM repair_directory WHERE property='practice' AND trade='plumbing' AND authorized=1 AND unit='Unit 4B'").get();
  }
  private checkRoute(owner:string,c:RecordSet) {
    if(contactRole[c.state.role]==='plumber' && (!c.state.permission || this.directory()?.vendor!==c.state.quote.repair.contractor))
      throw new Fault('No authorized plumber for this unit. Request human review.',409);
    if(c.state.role==='owner') {
      const proof=this.evidence?.status(owner,c.id);
      if(proof&&proof.status!=='accepted') throw new Fault('Review the requested photo before deciding.',409);
    }
  }
  checkEvidence(owner:string,id:string,revision:number) {
    const c=this.read(owner,id);
    if(c.revision!==revision || c.state.status!=='active' || !c.state.permission ||
       !['plumber','owner'].includes(c.state.role)||c.state.phase==='confirm') throw conflict();
  }
  list(owner:string) {
    this.expire();
    const rows=this.cases.all().filter(row=>row.owner===owner);
    const vendor=this.directory()?.vendor??null;
    let resolved=0;
    const counts=rows.map(row=>{
      const prior=resolved;
      if(JSON.parse(row.data).state.outcome==='resolved')resolved++;
      return prior;
    });
    const cases=rows.slice(-25).reverse().map((r,i)=>{
      const c=this.unpack(r);
      if(!c.state.permission)c.state.quote.repair.contractor='Unassigned';
      return {...c,evidence:this.evidence?.status(owner,c.id)??null,
        context:{unit:'Unit 4B',vendor:c.state.permission?vendor:null,priorResolved:counts[rows.length-1-i]!}};
    });
    return {enabled:!!this.dial,monitorEnabled:!!this.monitor,cases};
  }
  async action(owner:string,input:{action:string;id?:string;revision?:number;text?:string;consent?:boolean},stillActive:()=>boolean=()=>true){
    this.expire();
    if(input?.action==='start'){
      const id=randomUUID(),state=startCase(id);
      state.quote.repair.contractor=String(this.directory()?.vendor??'Unassigned');
      const data=JSON.stringify({state,events:[entry(state.role,'agent',greetingFor(state))]});
      this.cases.put({id,owner,revision:0,data,lease:null});
    } else {
      if(typeof input?.id!=='string'|| !Number.isSafeInteger(input.revision)) throw new Fault('Missing repair version.');
      const c=this.read(owner,input.id);
      if(c.state.status!=='active'||c.revision!==input.revision) throw conflict();
      if(input.action==='callback'){
        if(!this.dial||input.consent!==true) throw new Fault('Test calling is disabled or consent is missing.',403);
        this.checkRoute(owner,c);
        const pin=String(randomInt(100000,1000000)), ticket=randomUUID(), now=Date.now();
        const to=this.transaction(()=>{
          if(!this.destination||!contactRole[c.state.role])throw invalid();
          const calls=this.legs.all().filter(l=>l.created>now-3600000||l.phase!=='closed');
          if(calls.length>=8 || calls.some(x=>x.phase!=='closed'||Number(x.created)>now-30000))
            throw new Fault('A call is active or the test call limit was reached. Try later.',429);
          this.legs.put({ticket,owner,repair:c.id,role:c.state.role,sid:null,phase:'dialing',
            created:now,expires:now+90000,pin:hash(ticket,pin)});
          c.events.push(entry(c.state.role,'system','Test callback requested.'));
          this.save(c,ticket);
          return this.destination;
        });
        await this.flush();
        try {
          const announce=!!this.monitor && c.state.role!=='owner';
          if(announce) this.announced.add(ticket);
          const sid=await this.dial(to,ticket,announce);
          if(!/^CA[\da-f]{32}$/i.test(sid)||this.legs.all().some(l=>l.sid===sid))throw invalid();
          this.legs.put({...this.leg(ticket,'dialing'),sid});
          await this.flush();
        } catch {
          this.end(ticket);
          throw new Fault('Callback could not be verified. Refresh the case before retrying.',502);
        }
        return {...this.list(owner),pin};
      }
      if(input.action==='unavailable'){
        c.events.push(entry(c.state.role,'system',unavailable(c.state,this.checkingPrice.has(c.id))));
        this.save(c);
      } else if(input.action==='interrupt'||input.action==='turn'){
        await this.advance(owner,c,input.action==='interrupt'?null:input.text,null,stillActive);
      } else throw new Fault('Unknown repair action.');
    }
    if(remote(this.db))await this.db.flush();
    return this.list(owner);
  }
  // A relay may lose the final transcript without sending an interrupt.
  // Fence outstanding work with the stored revision. Never treat a fragment
  // as a caller turn or persist its text. Other stages can finish normally.
  fragment(source:{ticket:string}|{owner:string;id:string;revision:number},overlap:boolean){
    let c:RecordSet,lease:string|null=null;
    if('ticket' in source){
      lease=source.ticket;
      const leg=this.leg(lease,'connected');
      c=this.read(leg.owner,leg.repair,lease);
      if(c.state.role!==leg.role)throw invalid();
    }else{
      c=this.read(source.owner,source.id);
      if(c.revision!==source.revision)throw conflict();
    }
    const {state}=c;
    if(!overlap&&state.phase!=='confirm'&&!(state.role==='plumber'&&state.quote.amountCents)
       &&!state.readback&&!state.clarification)return;
    interruptCase(state,true);
    c.events.push(entry(state.role,'system','Unfinished reply. Awaiting clarification.'));
    this.save(c,lease);
  }
  private async advance(owner:string,c:RecordSet,text:string|null|undefined,lease:string|null=null,stillActive:()=>boolean=()=>true) {
    const {state,events}=c, role=state.role;
    if(text===null){
      interruptCase(state,this.checkingPrice.has(c.id));
      events.push(entry(role,'system','Readback interrupted. Awaiting clarification.'));
    } else {
      if(typeof text!=='string'||!text.trim()||text.length>500) throw new Fault('Provide a short reply.');
      if(role==='owner' && state.decision==='approve' && this.directory()?.vendor!==state.quote.repair.contractor)
        throw new Fault('The assigned plumber changed. Request a new quote.',409);
      if(this.checkingPrice.has(c.id)) throw conflict();
      const parsed=parse(text);
      const priceCheck=role==='plumber'&&parsed.amount&&!(parsed.confirmation&&parsed.amount===state.quote.amountCents);
      const propose=this.propose;
      let isTotal=true, proposal=null;
      // An unparseable replacement can also retire the previous amount.
      // Protect it until the entire utterance has been validated.
      const holdPrice=(priceCheck&&this.classify)||(propose&&role==='plumber'&&
        (priceCheck||(!parsed.confirmation&&state.quote.amountCents!==null)));
      if(holdPrice) this.checkingPrice.add(c.id);
      try {
        if(propose) proposal=await suggestion(propose,{role,phase:state.phase,text});
        if(priceCheck&&propose) isTotal=verifiedPrice(text,state.quote.amountCents,proposal,state.quote.events);
        if(priceCheck&&this.classify) isTotal=isTotal&&await this.classify(text).catch(()=>false);
      } finally { if(holdPrice) this.checkingPrice.delete(c.id); }
      const intent=role==='tenant'&&this.intent ? await this.intent(text).catch(()=>'UNKNOWN'):undefined;
      // An earlier confirmation can resume while a newer correction is still
      // awaiting classification. The revision check covers the reverse order.
      if(this.checkingPrice.has(c.id)) throw conflict();
      const vendor=role==='booking'?this.directory()?.vendor:undefined;
      const authorized=typeof vendor==='string'?vendor:undefined;
      const reply=propose?guidedReply(state,text,{isTotal,intent},authorized,proposal):
        speak(state,text,{isTotal,intent},authorized);
      events.push(entry(role,'caller',text),entry(role,'agent',reply));
    }
    if(!stillActive()) throw conflict();
    let reply=events.at(-1)!.text;
    if(state.status==='active' && (contactRole[state.role]==='plumber'||contactRole[role]==='plumber'||state.decision==='approve') && this.directory()?.vendor!==state.quote.repair.contractor) {
      state.status='escalated';
      state.outcome='No authorized plumber';
      reply='There is no approved plumber available. Please contact building management. No one has been dispatched.';
      events[events.length-1]=entry(role,'agent',reply);
    }
    if(role==='owner' && (state.decision==='approve'||state.quote.status==='approved')) {
      const proof=this.evidence?.status(owner,c.id);
      if(proof && proof.status!=='accepted') throw new Fault('Review the requested photo before approval.',409);
    }
    const done=role!==state.role||state.status!=='active';
    if(role!==state.role && state.status==='active') events.push(entry(state.role,'agent',greetingFor(state)));
    this.transaction(()=>{
      if(lease) {
        this.leg(lease,'connected');
        if(done) this.close(lease);
      }
      this.save(c,done?null:lease);
    });
    if(remote(this.db))await this.db.flush();
    return {reply,done};
  }
  private leg(ticket:string,phase:string) {
    const row=this.legs.get(ticket);
    if(!row||row.phase!==phase||row.expires<=Date.now())throw invalid();
    return row;
  }
  verify(ticket:string,sid:string,digits:string) {
    const l=this.leg(ticket,'dialing');
    if(l.sid!==sid || !/^\d{6}$/.test(digits)) throw invalid();
    if(hash(ticket,digits)!==l.pin){this.end(ticket);throw invalid();}
    this.legs.put({...l,phase:'verified',pin:null});
    const c=this.read(l.owner,l.repair,ticket);
    this.checkRoute(l.owner,c);
    return greetingFor(c.state);
  }
  monitored(ticket:string,sid:string) {
    const l=this.leg(ticket,'verified');
    if(l.sid!==sid) throw invalid();
    return l.role==='owner'||!this.announced.has(ticket)?undefined:this.monitor?.begin(ticket,sid,contactRole[l.role]!);
  }
  takeover(ticket:string,sid:string) {
    this.transaction(()=>{
      const l=this.leg(ticket,'connected');
      if(l.sid!==sid||l.role==='owner') throw invalid();
      const c=this.read(l.owner,l.repair,ticket);
      const text=speak(c.state,'I need a human');
      c.events.push(entry(l.role,'system','Supervisor requested a transfer. '+text));
      this.close(ticket);
      this.save(c);
    });
  }
  connect(ticket:string,sid:string) {
    const l=this.leg(ticket,'verified');
    if(l.sid!==sid) throw invalid();
    this.legs.put({...l,phase:'connected',expires:Date.now()+190000});
    return l.role!=='owner' && this.announced.has(ticket);
  }
  async hear(ticket:string,text:string|null) {
    const l=this.leg(ticket,'connected');
    const c=this.read(l.owner,l.repair,ticket);
    if(c.state.role!==l.role) throw invalid();
    return this.advance(l.owner,c,text,ticket);
  }
  private close(ticket:string){
    this.announced.delete(ticket);
    this.legs.put({...this.legs.get(ticket)!,phase:'closed',pin:null});
  }
  end(ticket:string,sid?:string){
    this.transaction(()=>{
      const leg=this.legs.get(ticket);
      if(!leg||leg.phase==='closed') return;
      if(sid!==undefined&&leg.sid!==sid) throw invalid();
      const c=this.read(leg.owner,leg.repair,ticket);
      c.events.push(entry(c.state.role,'system',unavailable(c.state,this.checkingPrice.has(c.id))));
      this.save(c);
      this.close(ticket);
    });
  }
}
