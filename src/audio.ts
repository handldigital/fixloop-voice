import { WebSocket } from 'ws';

type Track='inbound'|'outbound';
interface Listener {
  pong:boolean;
  sentAt:number;
}
interface Session {
  callSid:string;
  account:string;
  listeners:Map<WebSocket, Listener>;
  source?:WebSocket;
  expiry:NodeJS.Timeout;
  heartbeat:NodeJS.Timeout;
}
const maxQueued=16_384;
const open=(ws:WebSocket)=>ws.readyState===WebSocket.OPEN;
const stop=(ws:WebSocket,code=1008)=>{if(open(ws)) ws.close(code);};

// The caller verifies Twilio signatures and owner sessions before handing us sockets.
// Only parsed audio frames pass through. No recording, history, or catch-up queue.
export class AudioRelay {
  private sessions=new Map<string,Session>();
  constructor(private readonly idleMs=15_000){}

  register(id:string,callSid:string,account:string):void {
    if(!id||!callSid||!account||this.sessions.has(id)||this.sessions.size>=64 ||
      Array.from(this.sessions.values()).some(s=>s.callSid===callSid)) return;
    const listeners=new Map<WebSocket,Listener>();
    const expiry=setTimeout(()=>this.close(id),this.idleMs).unref();
    const heartbeat=setInterval(()=>{
      for(const [ws,listener] of listeners){
        if(!listener.pong || !open(ws)) {
          listeners.delete(ws);
          ws.terminate();
        } else {
          listener.pong=false;
          ws.ping();
        }
      }
    },5000).unref();
    this.sessions.set(id,{callSid,account,listeners,expiry,heartbeat});
  }

  subscribe(id:string,ws:WebSocket):void {
    const session=this.sessions.get(id);
    ws.on('error',()=>ws.terminate());
    if(!session||session.listeners.size>=3 || !open(ws)) return stop(ws);
    const listener={pong:true,sentAt:-Infinity};
    session.listeners.set(ws,listener);
    ws.on('pong',()=>{listener.pong=true;});
    ws.once('close',()=>session.listeners.delete(ws));
    // Listening is deliberately one-way. A listener cannot inject media or commands.
    ws.once('message',()=>{session.listeners.delete(ws);stop(ws);});
  }

  listening(id:string):boolean {
    const session=this.sessions.get(id);
    if(!session?.source||!open(session.source)) return false;
    const cutoff=Date.now()-2000;
    for(const [ws,listener] of session.listeners)
      if(open(ws)&&ws.bufferedAmount<=maxQueued&&listener.sentAt>=cutoff) return true;
    return false;
  }

  close(id:string):void {
    const session=this.sessions.get(id);
    if(!session) return;
    this.sessions.delete(id);
    clearTimeout(session.expiry);
    clearInterval(session.heartbeat);
    if(session.source) stop(session.source,1000);
    for(const ws of session.listeners.keys()) stop(ws,1000);
    session.listeners.clear();
  }

  attach(ws:WebSocket):void {
    let id='',sid='',connected=false,sequence=0;
    let tracks:Track[]=[];
    let windowStart=Date.now(), frames=0, bytes=0;
    const setup=setTimeout(()=>stop(ws),Math.min(this.idleMs,5000)).unref();
    const cleanup=()=>{
      clearTimeout(setup);
      if(id && this.sessions.get(id)?.source===ws) this.close(id);
    };
    const reject=()=>{stop(ws);cleanup();};
    ws.once('close',cleanup);
    ws.on('error',()=>{cleanup();ws.terminate();});
    ws.on('message',(data,binary)=>{
      if(!open(ws)) return;
      if(binary||!Buffer.isBuffer(data)||data.length>8192) return reject();
      const now=Date.now();
      if(now-windowStart>=1000){windowStart=now;frames=bytes=0;}
      bytes+=data.length;
      if(++frames>250||bytes>128*1024) return reject();
      try {
        const msg=JSON.parse(data.toString('utf8'));
        if(msg?.event==='connected' && !connected&&!id){
          connected=true;
          return;
        }
        if(msg.sequenceNumber!==undefined) {
          if(typeof msg.sequenceNumber!=='string'&&typeof msg.sequenceNumber!=='number') return reject();
          const next=Number(msg.sequenceNumber);
          if(!Number.isSafeInteger(next)||next<=sequence||String(next)!==String(msg.sequenceNumber))
            return reject();
          sequence=next;
        }
        if(!id){
          const start=msg.start;
          const monitor=start?.customParameters?.monitor;
          const session=this.sessions.get(monitor);
          const format=start?.mediaFormat;
          if(msg.event!=='start'||!session||session.source||
            session.callSid!==start.callSid||session.account!==start.accountSid||
            typeof msg.streamSid!=='string'||!/^MZ[a-f0-9]{32}$/i.test(msg.streamSid)||
            start.streamSid!==msg.streamSid||!Array.isArray(start.tracks)||
            !start.tracks.length||start.tracks.length>2||new Set(start.tracks).size!==start.tracks.length||
            !start.tracks.every((t:unknown)=>t==='inbound'||t==='outbound')||
            format?.encoding!=='audio/x-mulaw'||format.sampleRate!==8000||format.channels!==1)
            return reject();
          clearTimeout(setup);
          id=monitor;
          sid=msg.streamSid;
          tracks=start.tracks;
          session.source=ws;
          session.expiry.refresh();
          return;
        }
        const session=this.sessions.get(id);
        if(!session||session.source!==ws||msg.streamSid!==sid) return reject();
        if(msg.event==='stop') return this.close(id);
        const track=msg.media?.track,payload=msg.media?.payload;
        if(msg.event!=='media'||!tracks.includes(track)||typeof payload!=='string'||
          !payload.length||payload.length>4096||Buffer.from(payload,'base64').toString('base64')!==payload)
          return reject();
        session.expiry.refresh();
        const frame=JSON.stringify({track,payload});
        for(const [sink,listener] of session.listeners) {
          if(!open(sink)||sink.bufferedAmount+frame.length>maxQueued) {
            session.listeners.delete(sink);
            stop(sink,1013);
            continue;
          }
          sink.send(frame,{compress:false},err=>{if(err)sink.terminate();});
          listener.sentAt=now;
        }
      } catch {reject();}
    });
  }
}
