import {relaySpeech,timeTurn,finalPrompt,assentFragment,fragmentReminder} from './relay.js';
import twilio from 'twilio';
import { WebSocket } from 'ws';
import { Fault } from './domain.js';
import type { Repairs } from './repairs.js';

export function configureCallbacks(repairs:Repairs,env:NodeJS.ProcessEnv,origin:string,account:string,token:string) {
  if(env.FIXLOOP_CALLBACKS!=='true') return;
  const {FIXLOOP_TEST_TO:to,TWILIO_VOICE_FROM:from}=env;
  if(!to||!from||!/^\+(?!91)[1-9]\d{7,14}$/.test(from)||env.FIXLOOP_TEST_CONSENT!=='true')
    throw new Error('Test callbacks require a non-India voice caller ID and consented test route.');
  const client=twilio(account,token,{autoRetry:false,timeout:10000});
  repairs.enable(to,async(destination,ticket,monitored)=>{
    const path=origin+'/twilio/repairs/'+ticket;
    const call=await client.calls.create({
      to:destination,from,twiml:challenge(path,monitored),statusCallback:path+'/status',
      statusCallbackEvent:['completed'],statusCallbackMethod:'POST',
      record:false,timeout:25,timeLimit:180
    });
    return call.sid;
  });
}

export function challenge(path:string,monitored=false){
  const response=new twilio.twiml.VoiceResponse();
  response.gather({input:['dtmf'],numDigits:6,timeout:12,action:path+'/verify',method:'POST'})
    .say(monitored ? 'This is a FixLoop practice call. A supervisor can listen live and join. To consent to live monitoring, enter the six digit code on your screen. Otherwise, hang up now.' : 'This is a FixLoop automated test call. Enter the six digit code on your screen, or hang up to cancel.');
  response.hangup();
  return response.toString();
}

// Called after signature, account and CallSid validation in the main voice listener.
export function repairWebhook(repairs:Repairs,ticket:string,step:string,form:Record<string,string>,relay:string){
  const xml=new twilio.twiml.VoiceResponse();
  const sid=form.CallSid!;
  if(step==='handoff'){
    const target=repairs.monitor?.handoff(ticket,sid);
    if(target) {
      xml.stop().stream({name:'supervisor'});
      xml.say('Connecting you to a supervisor. If they are unavailable, contact building management directly.');
      const client=xml.dial({timeout:18,timeLimit:180,record:'do-not-record'}).client();
      client.identity(target.identity);
      client.parameter({name:'monitorId',value:target.id});
    }
    xml.hangup();
  } else if(step==='status'){
    if(['completed','no-answer','failed','canceled','busy'].includes(form.CallStatus||'')) repairs.end(ticket,sid);
  } else {
    let welcomeGreeting:string;
    try { welcomeGreeting=repairs.verify(ticket,sid,form.Digits||''); }
    catch(e) {
      if(!(e instanceof Fault)) throw e;
      xml.hangup();
      return xml.toString();
    }
    const id=repairs.monitored(ticket,sid);
    if(id) {
      xml.start().stream({name:'supervisor',track:'both_tracks',url:relay.replace('/twilio/relay','/twilio/audio')})
        .parameter({name:'monitor',value:id});
    }
    const action=relay.replace('wss:','https:').replace('/twilio/relay','/twilio/repairs/'+ticket+'/handoff');
    xml.connect(id?{action,method:'POST'}:{}).conversationRelay({
      ...relaySpeech, url:relay, welcomeGreeting,
      // @ts-expect-error The TwiML attribute uses the speech enum with this SDK version.
      reportInputDuringAgentSpeech:'speech'
    }).parameter({name:'repair',value:ticket});
  }
  return xml.toString();
}

// A separate relay session for each role. End when a handoff becomes ready.
// Only a signed-in operator can start another call.
export function handleRepair(ws:WebSocket,repairs:Repairs,ticket:string,sid:string,silenceMs:number){
  const supervised=repairs.connect(ticket,sid) && repairs.monitor;
  let finished=false;
  let generation=0;
  let pending=false,suspended=false;
  const missed=fragmentReminder(()=>{
    if(!finished&&ws.readyState===WebSocket.OPEN)
      ws.send(JSON.stringify({type:'text',token:'I missed part of that. Please repeat your full reply.',last:true}));
  });
  let timer:NodeJS.Timeout;
  function arm(ms:number) {
    clearTimeout(timer);
    timer=setTimeout(()=>{
      if(ws.readyState===WebSocket.OPEN) ws.send(JSON.stringify({type:'end'}));
      finished=true;
      timer=setTimeout(()=>ws.close(1000),2500);
    },ms);
  }
  let released=false;
  function release(){
    if(released) return;
    released=true;
    missed.cancel();
    finished=true;
    clearTimeout(timer);
    if(supervised) supervised.finish(ticket);
    try { repairs.end(ticket); } catch { console.error('Could not release repair call.'); }
  }
  ws.once('close',release);
  arm(silenceMs);
  if(supervised) supervised.bind(ticket,sid,()=>{
    if(finished || ws.readyState!==WebSocket.OPEN) throw new Fault('Call no longer active.',409);
    repairs.takeover(ticket,sid);
    missed.cancel();
    finished=true;
    generation++;
    clearTimeout(timer);
    ws.send(JSON.stringify({type:'end',handoffData:JSON.stringify({reasonCode:'supervisor'})}));
    timer=setTimeout(()=>ws.close(1000),4000);
  });
  ws.on('message',async(raw,binary)=>{
    if(finished||ws.readyState!==WebSocket.OPEN) return;
    let finish:ReturnType<typeof timeTurn>|undefined;
    let outcome:'reply'|'discarded'|'error'='discarded';
    try {
      if(binary) throw invalid();
      const m=JSON.parse(raw.toString());
      if(m.type==='setup'||m.type==='error') throw invalid();
      if(m.type==='prompt'&&!finalPrompt(m)){
        if(suspended){missed.extend();return;}
        if(!pending&&assentFragment(m.voicePrompt))return;
        generation++;
        repairs.fragment({ticket},pending);
        missed.wait();
        suspended=true;
        pending=false;
        arm(silenceMs);
        return;
      }
      if(m.type!=='interrupt'&&m.type!=='prompt')return;
      missed.cancel();
      suspended=false;
      if(m.type==='interrupt'){
        generation++;
        pending=false;
        await repairs.hear(ticket,null);
        arm(silenceMs);
        return;
      }
      finish=timeTurn('callback');
      if(typeof m.voicePrompt!=='string'||!m.voicePrompt.trim()||m.voicePrompt.length>500)
        throw invalid();
      // A second final arriving while classification is pending cannot confirm
      // a price that has not been read back. Discard it and request repetition.
      if(pending){
        generation++;
        await repairs.hear(ticket,null);
        pending=false;
        outcome='reply';
        ws.send(JSON.stringify({type:'text',token:'I heard overlapping replies. Please repeat the correction or request.',last:true}));
        arm(silenceMs);
        return;
      }
      const turn=++generation;
      pending=true;
      const result=await repairs.hear(ticket,m.voicePrompt).catch(err=>{
        if(turn===generation) throw err;
      });
      if(!result||turn!==generation||finished||ws.readyState!==WebSocket.OPEN) return;
      pending=false;
      ws.send(JSON.stringify({type:'text',token:result.reply,last:true}));
      outcome='reply';
      finished=result.done;
      arm(finished?Math.max(6500,result.reply.split(' ').length*490):silenceMs);
    } catch { outcome='error'; finished=true; ws.close(1008); }
    finally { finish?.(outcome); }
  });
  return release;
}
function invalid(){return new Fault('Unexpected relay message.');}
