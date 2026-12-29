// Recognition hints intentionally omit prices, names of callers and decisions.
// Keep short responses available for an explicit re-ask after interruptions.
export const relaySpeech={
  language:'en-US',ttsProvider:'Amazon',voice:'Joanna-Neural',
  hints:'FixLoop,plumber,kitchen sink,faucet,drip,parts and labor',
  ignoreBackchannel:false,interruptible:'speech',echoPromptFiltering:true,partialPromptOnHangup:false
} as const;

// An interim result may be the last thing we ever hear. It has no
// authority to confirm anything, even if the provider marks a turn start
// as last. Only narrow assent prefixes can leave a pending question intact.
export function finalPrompt(m:{type?:unknown;last?:unknown;turnState?:unknown}){
  return m.type==='prompt'&&m.last===true&&(m.turnState===undefined||m.turnState==='end');
}
export function assentFragment(text:unknown){
  if(typeof text!=='string'||text.length>64)return false;
  const phrase=text.toLowerCase().trim().replace(/[,!.]+$/,'').replace(/,\s+/g,' ');
  return /^(?:y|ye|yes|yep|yea|yeah|yup|correct|(?:yes )?(?:i|(?:i )?confirm))$/.test(phrase);
}

// A dropped final must not leave a caller waiting through the whole idle
// timeout. A stream of partials schedules one reminder after the last one.
export function fragmentReminder(repeat:()=>void){
  let timer:NodeJS.Timeout|undefined;
  const cancel=()=>{clearTimeout(timer);timer=undefined;};
  return {
    cancel,
    wait(){
      clearTimeout(timer);
      timer=setTimeout(()=>{timer=undefined;repeat();},2200);
    },
    extend(){
      if(timer)timer.refresh();
    }
  };
}

// Measure a final prompt through dispatch, including queue and classifier time.
// The interface deliberately cannot accept request data or arbitrary errors.
export function timeTurn(route:'quote'|'practice'|'callback'|'judge') {
  const start=performance.now();
  return (outcome:'reply'|'discarded'|'error'|'end')=>{
    const durationMs=Math.round((performance.now()-start)*100)/100;
    console.info(JSON.stringify({event:'voice_turn',route,outcome,durationMs}));
  };
}

// Shared by the signed quote and practice routes on a single voice process.
// Recheck capacity during setup, since tickets can precede other connections.
export class InboundLimit {
  private starts=new Map<string,number>();
  private live=new Set<string>();
  get count(){return this.live.size;}
  admit(sid:string,now=Date.now()){
    for(const [id,started] of this.starts) if(started<=now-60000) this.starts.delete(id);
    if(this.starts.has(sid)||this.live.has(sid)) return true;
    if(this.starts.size>=20||this.live.size>=8) return false;
    this.starts.set(sid,now);
    return true;
  }
  connect(sid:string,setup:()=>void){
    if(this.live.has(sid)||this.live.size>=8) throw new Error('Inbound capacity unavailable.');
    setup();
    this.live.add(sid);
    return ()=>this.live.delete(sid);
  }
}
