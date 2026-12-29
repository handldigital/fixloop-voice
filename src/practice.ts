import {timeTurn,finalPrompt,assentFragment,fragmentReminder} from './relay.js';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {WebSocket} from 'ws';
import {Fault} from './domain.js';
import {Repairs} from './repairs.js';

export const introduction='Welcome to FixLoop’s practice line. You play three roles. Use fictional details only. First, as the tenant, tell me about a kitchen sink leak.';

// A dedicated inbound practice route. Each connection owns its in-memory
// database. Only the optional classifiers are shared with the private service.
export class Practice {
  private invites=new Map<string,{sid:string,until:number}>();
  constructor(private source:Repairs){}
  invite(sid:string){
    const now=Date.now();
    for(const [key,item] of this.invites) {
      if(item.until<=now) this.invites.delete(key);
      else if(item.sid===sid) return key;
    }
    if(this.invites.size>=64) throw new Fault('Practice line is busy.',429);
    const key=randomUUID();
    this.invites.set(key,{sid,until:now+60000});
    return key;
  }
  connect(ws:WebSocket,sid:string,key:string) {
    const invite=this.invites.get(key);
    if(!invite||invite.sid!==sid||invite.until<=Date.now()) throw new Fault('Unknown practice session.',403);
    this.invites.delete(key);
    const db=new DatabaseSync(':memory:');
    const r=new Repairs(db);
    r.classify=this.source.classify;
    r.propose=this.source.propose;
    r.intent=this.source.intent;
    const user='practice';
    let turn=0,pending=false,closed=false,suspended=false;
    let alarm:NodeJS.Timeout;
    const expiry=setTimeout(()=>end(),300000);
    function end() {
      if(closed) return;
      closed=true;
      missed.cancel();
      clearTimeout(alarm);
      clearTimeout(expiry);
      turn++;
      if(ws.readyState===WebSocket.OPEN){
        ws.send(JSON.stringify({type:'end'}));
        ws.close(1000);
      }
      db.close();
    }
    function arm(ms=45000){clearTimeout(alarm);alarm=setTimeout(end,ms);}
    function say(token:string){if(!closed&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'text',token,last:true}));}
    const missed=fragmentReminder(()=>say('I missed part of that. Please repeat your full reply.'));
    arm();
    ws.once('close',end);
    void r.action(user,{action:'start'}).catch(end);
    ws.on('message',async (raw,binary)=>{
      if(closed) return;
      let seq=turn;
      let finish:ReturnType<typeof timeTurn>|undefined;
      let outcome:'reply'|'discarded'|'error'='discarded';
      try {
        if(binary) return end();
        const m=JSON.parse(raw.toString());
        if(m.type==='setup'||m.type==='error') return end();
        if(m.type==='prompt'&&!finalPrompt(m)){
          if(suspended){missed.extend();return;}
          if(!pending&&assentFragment(m.voicePrompt))return;
          const c=r.list(user).cases[0]!;
          if(c.state.status!=='active')return;
          seq=++turn;
          r.fragment({owner:user,id:c.id,revision:c.revision},pending);
          missed.wait();
          suspended=true;
          pending=false;
          arm();
          return;
        }
        if(m.type!=='interrupt'&&m.type!=='prompt')return;
        missed.cancel();
        suspended=false;
        if(m.type==='prompt') finish=timeTurn('practice');
        const c=r.list(user).cases[0]!;
        if(c.state.status!=='active') return;
        seq=++turn;
        arm();
        const overlap=pending;
        pending=false;
        const stillActive=()=>!closed&&turn===seq;
        if(m.type==='interrupt'||overlap) {
          await r.action(user,{id:c.id,revision:c.revision,action:'interrupt'},stillActive);
          if(overlap&&m.type!=='interrupt'&&stillActive()){
            say('Please repeat that correction.');
            outcome='reply';
          }
          return;
        }
        pending=true;
        const result=await r.action(user,{id:c.id,revision:c.revision,action:'turn',text:m.voicePrompt},stillActive);
        if(!stillActive()) return;
        pending=false;
        const {state,events}=result.cases[0]!;
        const line=events.at(-1)!.text;
        if(state.status!=='active'){
          say(line);
          arm(Math.max(8000,line.split(' ').length*540));
        } else if(c.state.role!==state.role) {
          const role={tenant:'tenant',plumber:'plumber',owner:'owner',schedule:'plumber',booking:'tenant',work:'plumber',update:'tenant'}[state.role];
          say('Now play the '+role+'. '+line.replace(/^This is FixLoop’s automated practice line\. /,''));
        } else say(line);
        outcome='reply';
      } catch {outcome='error';if(seq===turn) end();}
      finally {finish?.(outcome);}
    });
  }
}
