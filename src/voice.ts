import {JudgeRooms,judgeGreeting,judgeLimitMs,challengesReview,needsNewPrice} from './judge.js';
import {proxyAddresses} from './owner.js';
import { InboundLimit, relaySpeech, timeTurn, finalPrompt, assentFragment, fragmentReminder } from './relay.js';
import { Practice, introduction } from './practice.js';
import { handleRepair, repairWebhook } from './callback.js';
import { probe } from './probe.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import twilio from 'twilio';
import { Fault, greeting, parse, price, type State } from './domain.js';
import { body, fail } from './http.js';
import type { Service } from './service.js';

interface Config {
  origin: string;
  token: string;
  account: string;
  owner?: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
  ownerActivity?:()=>{ownerSessions:number;lastActivity:number};
  monitorSession?: (req:IncomingMessage)=>string|undefined;
  practice?: boolean;
  judge?: boolean;
  trustedProxies?: string[];
  localJudgePreview?: boolean;
  setupMs?: number;
  silenceMs?: number;
}

export function voice(service: Service, config: Config) {
  const base = new URL(config.origin);
  if (base.protocol !== 'https:' || base.href !== base.origin + '/' || !config.token || !config.account)
    throw new Error('Use a public HTTPS origin and Twilio credentials.');
  const relay = base.origin.replace('https:', 'wss:') + '/twilio/relay';
  const practiceLine=config.practice?new Practice(service.store.repairs):undefined;
  const rooms=config.judge?new JudgeRooms(proxyAddresses(config.trustedProxies??[])):undefined;
  const inbound=new InboundLimit();
  const sessions = new Set<() => void>();
  let draining = false;
  let lastActivity=Date.now();
  const transfers=new Map<string,number>();
  function activity(){
    const owner=config.ownerActivity?.();
    const now=Date.now();
    for(const [id,until] of transfers)if(now>=until)transfers.delete(id);
    return {activeCalls:inbound.count+service.store.repairs.activeLegs()+transfers.size,
      ownerSessions:owner?.ownerSessions??0,lastActivity:Math.max(lastActivity,owner?.lastActivity??0)};
  }

  function valid(req: IncomingMessage, url: string, form: Record<string,string> = {}) {
    const sig = req.headers['x-twilio-signature'];
    return typeof sig === 'string' && twilio.validateRequest(config.token,sig,url,form);
  }

  const server = createServer(async (req,res) => {
    if(!service.store.healthy){res.writeHead(503).end();return;}
    if (probe(req, res, !draining)) return;
    try {
      if (draining) throw new Fault('Service restarting.',503);
      if(rooms&&/^\/(?:judge(?:-logo\.svg|\.css|\.js)?|api\/judge\/(?:pair|decision|status))$/.test(req.url??'')){
        const local=config.localJudgePreview&&req.socket.localAddress==='127.0.0.1'&&req.socket.remoteAddress==='127.0.0.1';
        await rooms.web(req,res,local?'http://127.0.0.1:'+req.socket.localPort:base.origin);
        return;
      }
      if (config.owner && req.headers.host===base.host && await service.store.evidence.public(req,res)) return;
      if (config.owner && /^\/(?:api\/)?owner(?:[/?]|$)/.test(req.url || '')) {
        await config.owner(req, res);
        return;
      }
      const repair=req.url?.match(/^\/twilio\/repairs\/([a-f0-9-]{36})\/(verify|status|handoff)$/);
      const practice=practiceLine && req.url==='/twilio/practice' ? practiceLine : undefined;
      const judge=rooms&&req.url==='/twilio/judge'?rooms:undefined;
      const sdk=service.store.repairs.monitor&&req.url==='/twilio/owner-voice';
      if (req.method !== 'POST' || (!sdk && !repair && !practice && !judge && req.url !== '/twilio/voice')) throw new Fault('Not found.',404);
      if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded')
        throw new Fault('Expected form.',415);
      const params = new URLSearchParams(await body(req));
      const form = Object.fromEntries(params);
      if (params.size !== Object.keys(form).length || !valid(req,base.origin + req.url,form) ||
          form.AccountSid !== config.account || !/^CA[a-f0-9]{32}$/i.test(form.CallSid || ''))
        throw new Fault('Invalid webhook.',403);
      lastActivity=Date.now();
      if (sdk) {
        // Monitoring is receive-only. The signed repair handoff connects the
        // owner after authorization. The browser must never choose a target.
        const xml=new twilio.twiml.VoiceResponse();
        xml.reject({reason:'rejected'});
        res.writeHead(200,{'Content-Type':'text/xml','Cache-Control':'no-store'}).end(xml.toString());
        return;
      }
      if (repair) {
        const response=repairWebhook(service.store.repairs,repair[1]!,repair[2]!,form,relay);
        await service.store.flush();
        if(repair[2]==='handoff'&&response.includes('<Dial'))transfers.set(form.CallSid!,Date.now()+210000);
        if(repair[2]==='status'&&['completed','failed','canceled','busy','no-answer'].includes(form.CallStatus||''))transfers.delete(form.CallSid!);
        res.writeHead(200,{'Content-Type':'text/xml','Cache-Control':'no-store'}).end(response);
        return;
      }
      if(!inbound.admit(form.CallSid!)){
        res.setHeader('Retry-After','60');
        throw new Fault('Inbound call limit reached.',429);
      }
      const ticket = (judge??practice??service.store).invite(form.CallSid!);
      await service.store.flush();
      const xml = new twilio.twiml.VoiceResponse();
      xml.connect().conversationRelay({
        ...relaySpeech, url:relay, welcomeGreeting:judge?judgeGreeting:practice?introduction:greeting,
        // @ts-expect-error Twilio 6.4.1 still types the TwiML speech/none/any/dtmf enum as boolean.
        reportInputDuringAgentSpeech:'speech',
        applicationReconnect:!practice&&!judge
      }).parameter({name:judge?'judge':practice?'practice':'ticket',value:ticket});
      res.writeHead(200,{'Content-Type':'text/xml','Cache-Control':'no-store'}).end(xml.toString());
    } catch (error) { fail(res,error); }
  });

  const wss = new WebSocketServer({noServer:true, maxPayload:16384});
  server.on('upgrade',(req,socket,head) => {
    if (!service.store.healthy || draining || wss.clients.size >= 64) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    const monitor=service.store.repairs.monitor;
    if(monitor && req.url==='/twilio/audio' && (valid(req,base.origin+req.url)||valid(req,base.origin.replace('https:','wss:')+req.url))){
      wss.handleUpgrade(req,socket,head,ws=>{
        ws.on('error',()=>ws.terminate());
        monitor.audio.attach(ws);
      });
      return;
    }
    if(monitor && req.url?.startsWith('/owner/listen?')){
      const session=config.monitorSession?.(req);
      const ticket=new URL(req.url,base).searchParams.get('ticket');
      if(session && ticket){
        wss.handleUpgrade(req,socket,head,ws=>{
          ws.on('error',()=>ws.terminate());
          try {monitor.subscribe(ws,ticket,session);} catch {ws.close(1008);}
        });
        return;
      }
    }
    if (req.url !== '/twilio/relay' ||
        !(valid(req,relay) || valid(req,base.origin + req.url))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req,socket,head,ws => {
      ws.on('message',()=>{lastActivity=Date.now();});
      ws.once('close',()=>{lastActivity=Date.now();});
      let id: string | undefined;
      let sessionService=service;
      let judge:ReturnType<JudgeRooms['connect']>|undefined;
      let judgeTimeout:NodeJS.Timeout|undefined;
      let releaseInbound:(()=>void)|undefined;
      let cutoffs=0,ending=false;
      let epoch = 0;
      let queued = 0;
      let queue = Promise.resolve();
      let readback: number | undefined;
      let closed = false;
      let releaseRepair:(()=>void)|undefined;
      let timer = setTimeout(() => ws.close(1008), config.setupMs ?? 5000);

      function send(token: string) {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({type:'text',token,last:true}));
      }

      // ConversationRelay emits no prompt when the caller stays silent.
      function idle(remind = true) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (closed || ws.readyState !== WebSocket.OPEN) return;
          if (remind) {
            send('Are you still there? You can say a new total or ask me to repeat it.');
            idle(false);
          } else {
            ws.send(JSON.stringify({type:'end'}));
            timer = setTimeout(() => ws.close(1000), 3000);
          }
        }, config.silenceMs ?? 25000);
      }

      const missed=fragmentReminder(()=>{
        if(!closed&&!ending)send('I missed part of that. Please repeat your complete total in dollars.');
      });

      function issueReview(state:State,explanation=''){
        if(!judge||ending||closed||ws.readyState!==WebSocket.OPEN) return;
        clearTimeout(timer);
        send(explanation+judge.offer(state));
        timer=setTimeout(()=>finishJudge('The review time expired. No decision was recorded.'),120000);
      }

      // Withdraw immediately on barge-in. A silent gap must not leave the
      // caller waiting for a final prompt that never arrives. Never turn a
      // possible partial correction into approval of the previous amount.
      let partialChange=false,discardPartial=false,heardAside=false;
      function suspendReview(session:string,state:State,discard:boolean) {
        sessionService.interrupt(session,discard);
        const current=sessionService.store.read(session).state;
        readback=discard?undefined:current.version;
        send(discard?'I heard a possible change. Please repeat the complete total in dollars.':
          'Is '+price(state.amountCents!)+' still your total? Please say yes or no.');
        idle();
      }
      function awaitFinal(session:string,fragment:string){
        if(fragment.trim()){
          const unknown=challengesReview(fragment,true);
          partialChange ||= unknown;
          discardPartial ||= unknown&&needsNewPrice(fragment);
          heardAside ||= !unknown;
        }
        clearTimeout(timer);
        const at=epoch;
        timer=setTimeout(()=>{
          if(!judge||closed||ending||at!==epoch||queued||ws.readyState!==WebSocket.OPEN) return;
          const {state}=sessionService.store.read(session);
          if(state.status!=='pending'&&state.status!=='confirming') return;
          if(state.status==='confirming'||partialChange||!heardAside) suspendReview(session,state,discardPartial);
          else issueReview(state,'I missed part of that. Here is a new code. ');
          partialChange=discardPartial=heardAside=false;
        },2200);
      }

      function finishJudge(token:string){
        clearTimeout(timer);
        ending=true;
        ws.send(JSON.stringify({type:'text',token,last:true,interruptible:false}));
        timer=setTimeout(()=>{
          if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify({type:'end'}));
          timer=setTimeout(()=>ws.close(1000),3000);
        },11000);
      }

      function close() {
        if (closed) return;
        closed = true;
        missed.cancel();
        releaseRepair?.();
        clearTimeout(timer);
        clearTimeout(judgeTimeout);
        sessions.delete(stop);
        epoch++;
        releaseInbound?.();
        if(judge){
          judge.revoke();
          // A pending model check must observe the closed socket before disposal.
          void queue.finally(()=>sessionService.store.close());
          return;
        }
        if (!id) return;
        try {
          // A correction cut off while the model was checking it must block the old quote.
          if (queued) service.interrupt(id,true);
          service.store.endCall(id);
        } catch {
          console.error('Could not finalize the voice session.');
        }
      }
      function stop() {
        close();
        ws.close(1001);
        const limit = setTimeout(() => ws.terminate(), 2000);
        ws.once('close', () => clearTimeout(limit));
      }
      sessions.add(stop);
      ws.once('close',close);
      ws.on('error',() => ws.terminate());
      const onMessage = (raw:import('ws').RawData,binary:boolean) => {
        if (closed || ending || ws.readyState !== WebSocket.OPEN) return;
        try {
          if (binary) throw new Error();
          const m = JSON.parse(raw.toString());
          if (!id) {
            if(rooms&&m.type==='setup'&&m.accountSid===config.account&&typeof m.callSid==='string'&&typeof m.customParameters?.judge==='string'){
              releaseInbound=inbound.connect(m.callSid,()=>{
                judge=rooms.connect(m.callSid,m.customParameters.judge,service,
                  ()=>!closed&&!ending&&!queued&&ws.readyState===WebSocket.OPEN,finishJudge);
                // Absolute session deadline independent of silence and code rotation.
                judgeTimeout=setTimeout(()=>{
                  if(ending||closed)return;
                  judge?.revoke();
                  ending=true;
                  if(ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'end'}));
                  stop();
                },judgeLimitMs);
                sessionService=judge.session;
                id=judge.id;
              });
              idle();
              return;
            }
            if(practiceLine && m.type==='setup' && m.accountSid===config.account &&
                typeof m.customParameters?.practice==='string') {
              releaseInbound=inbound.connect(m.callSid,()=>{
                practiceLine.connect(ws,m.callSid,m.customParameters.practice);
              });
              clearTimeout(timer);
              ws.off('message',onMessage);
              return;
            }
            if (m.type==='setup' && m.accountSid===config.account && typeof m.callSid==='string' &&
                typeof m.customParameters?.repair==='string') {
              releaseRepair=handleRepair(ws,service.store.repairs,m.customParameters.repair,m.callSid,config.silenceMs??35000);
              clearTimeout(timer);
              ws.off('message',onMessage);
              return;
            }
            if (m.type !== 'setup' || m.accountSid !== config.account ||
                typeof m.callSid !== 'string' || typeof m.customParameters?.ticket !== 'string') throw new Error();
            releaseInbound=inbound.connect(m.callSid,()=>{
              id=service.store.connect(m.callSid,m.customParameters.ticket);
            });
            idle();
            return;
          }
          if (m.type === 'setup' || m.type === 'error') throw new Error();
          // Withdraw web access as soon as speech resumes, before awaiting
          // the model, even for a partial prompt that never becomes final.
          const final=finalPrompt(m);
          if(final||m.type==='interrupt')missed.cancel();
          if(!judge&&m.type==='prompt'&&!final){
            // No separate interrupt event is guaranteed. Retire a review
            // synchronously, before a dashboard decision or socket close can
            // race this fragment. A later final must stand on its own.
            const {status}=sessionService.store.read(id).state;
            if(queued||status==='pending'||(status==='confirming'&&!assentFragment(m.voicePrompt))){
              epoch++;
              readback=undefined;
              sessionService.interrupt(id,true);
              idle();
              missed.wait();
            }else missed.extend();
            return;
          }
          if(judge&&(m.type==='interrupt'||m.type==='prompt')){
            judge.revoke();
            if(!final&&queued&&m.type==='prompt'){
              // A partial can arrive in the very same frame batch as a yes.
              // Invalidate that in-flight reply before it can issue a code.
              epoch++;
              readback=undefined;
              sessionService.interrupt(id,true);
              send('I heard another reply. Please repeat your complete total in dollars.');
              idle();
              return;
            }
            const status=sessionService.store.read(id).state.status;
            if(!final&&!queued&&status==='confirming'&&m.type==='prompt'){
              // A lost replacement can also arrive during the re-confirmation.
              // A full yes fragment alone carries no authority or change.
              const fragment=typeof m.voicePrompt==='string'?m.voicePrompt:'';
              const intent=parse(fragment);
              if(!intent.confirmation||intent.amount)awaitFinal(id,fragment);
              return;
            }
            if(!final&&!queued&&status==='pending'){
              if(m.type==='interrupt') epoch++;
              awaitFinal(id,typeof m.voicePrompt==='string'?m.voicePrompt:'');
              return;
            }
          }
          if (m.type === 'interrupt') {
            epoch++;
            readback = undefined;
            sessionService.interrupt(id,queued>0);
            idle();
            return;
          }
          if(!final) return;
          const text = m.voicePrompt;
          if (typeof text !== 'string' || queued >= 8) throw new Error();
          const finish=timeTurn(judge?'judge':'quote');
          const possibleChange=partialChange,discard=discardPartial;
          partialChange=discardPartial=heardAside=false;
          if(judge&&!queued&&possibleChange&&sessionService.store.read(id).state.status==='confirming'){
            const intent=parse(text);
            if(!intent.amount||intent.confirmation){
              suspendReview(id,sessionService.store.read(id).state,discard||needsNewPrice(text));
              finish('reply');
              return;
            }
          }
          if(judge&&!queued&&sessionService.store.read(id).state.status==='pending'){
            const {state}=sessionService.store.read(id);
            if(!possibleChange&&!challengesReview(text)){
              issueReview(state);
              finish('reply');
              return;
            }
            const parsed=parse(text);
            if(!parsed.amount||parsed.confirmation){
              suspendReview(id,state,discard||needsNewPrice(text));
              finish('reply');
              return;
            }
          }
          if (!text.trim() || text.length > 500) {
            epoch++;
            readback = undefined;
            sessionService.interrupt(id,queued>0);
            send('Could you give me just the final repair total in dollars?');
            idle(false);
            finish('reply');
            return;
          }
          const current = epoch;
          const session = id;
          const heard = readback;
          readback = undefined;
          queued++;
          clearTimeout(timer);
          let outcome:Parameters<typeof finish>[0]='discarded';
          queue = queue.then(async () => {
            const stale = () => ending || epoch !== current || ws.readyState !== WebSocket.OPEN;
            if (stale()) return;
            const {state} = sessionService.store.read(session);
            if (state.status === 'approved' || state.status === 'declined') {
              outcome='reply';
              send('The owner has already made a decision. Please contact the owner about changes.');
              idle(false);
              return;
            }

            // A buffered yes from before the latest readback cannot confirm a new price.
            const intent = parse(text);
            if (state.status === 'confirming' && state.amountCents && heard !== state.version &&
                intent.confirmation && (!intent.amount || intent.amount === state.amountCents)) {
              // utteranceUntilInterrupt describes playback, never consent.
              // Buffered duplicates share the outstanding prompt.
              if(readback===state.version) return;
              if(++cutoffs>=4){
                ending=true;
                outcome='end';
                ws.send(JSON.stringify({type:'end'}));
                timer=setTimeout(()=>ws.close(1000),3000);
                return;
              }
              outcome='reply';
              send((cutoffs===1?'':cutoffs===2?'Please wait. ':'After I finish, ')+price(state.amountCents)+', yes?');
              readback = state.version;
              idle();
              return;
            }

            const result = await sessionService.speech(session,randomUUID(),text,stale);
            if (stale()) return;
            cutoffs=0;
            outcome='reply';
            if(judge&&result.state.status==='pending'){
              if(queued===1) issueReview(result.state);
              return;
            }
            send(result.state.events.at(-1)!.text);
            if (result.state.status === 'confirming') readback = result.state.version;
            idle(result.state.status !== 'pending');
          }).catch(() => {
            outcome='error';
            if (ws.readyState === WebSocket.OPEN) ws.close(1011);
          }).finally(() => { queued--; finish(outcome); });
        } catch { ws.close(1008); }
      };
      ws.on('message',onMessage);
    });
  });
  return Object.assign(server, {
    activity,
    drain() {
      draining = true;
      for (const stop of sessions) stop();
      for(const ws of wss.clients) ws.close(1001);
    }
  });
}
