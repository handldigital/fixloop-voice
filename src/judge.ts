import {randomBytes,randomInt,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {Fault,price,type State} from './domain.js';
import {body} from './http.js';
import {loginClient} from './owner.js';
import type {Service} from './service.js';

// Only complete, harmless utterances may renew a confirmed review.
// An unrecognised fragment is never sufficient to mint a capability.
// A fragment such as “got it” may still become “got it wrong”, so replies in
// the second list count only when the sentence is final.
export function challengesReview(raw:string,partial=false){
  const line=raw.toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g,' ').trim()
    .replace(/[.?!]+$/,'').replace(/^please /,'').replace(/,? please$/,'');
  const complete=[
    /^(?:(?:okay|ok|great|perfect|alright)[, ]+)?(?:got it|yes|yep|yeah|yup|great|perfect|alright|uh[- ]?huh|mm[- ]?hmm|thanks|thank you)$/,
    /^(?:(?:okay|ok|yes|yep)[, ]+)?i(?:'m| am) (?:(?:entering|typing) it(?: in)?(?: now)?|on the page(?: now)?|looking at it(?: now)?)$/,
    /^(?:how long do i have|is any(?:one|body) there|are you (?:still )?there|hello there)$/
  ];
  if(!partial&&complete.some(pattern=>pattern.test(line)))return false;
  return ![
    /^(?:okay|ok|thanks|thank you|hello|hi|can you hear me|hold on a second|(?:just )?(?:one|a) (?:second|moment|minute))$/,
    /^i (?:am not able to|can't|cannot) hear you$/,
    /^(?:i (?:did not|didn't|couldn't) (?:hear|catch|get)|(?:(?:can|could|would) you (?:please )?)?(?:repeat|read|say)) (?:the |that |those |my )?(?:code|digits|review code)(?: again| one more time)?$/,
    /^(?:where (?:do|should) i enter (?:it|the code)|(?:the |my )?code (?:is not|isn't|isn’t) working|i (?:don't|do not|can't|cannot) see the page)$/,
    /^(?:what (?:was|is) (?:the |my )?total|can you repeat the total)$/
  ].some(pattern=>pattern.test(line));
}

// This only chooses between two safe outcomes for unknown speech. Both
// revoke the previous version. Explicit changes require a standalone price.
export function needsNewPrice(raw:string){
  return /[\d$€£₹%]|\b(?:hundred|thousand|dollars?|bucks|cents?|tax|materials?|labou?r|parts?|error|adjust|too high|too low|wrong|mistake|incorrect|charge|scope|extra|discount|no|not|cancel|withdraw|stop|forget|never mind|human|operator|person|representative)\b/i.test(raw);
}

export const judgeLimitMs=300_000;

// loginClient has already validated and canonicalized the address. Group
// rotating IPv6 privacy addresses under the same /64 attempt budget.
function bucket(ip:string){
  if(!ip.includes(':'))return ip;
  const [left,right]=ip.split('::');
  const start=left?left.split(':'):[];
  const end=right?right.split(':'):[];
  const expanded=[...start,...Array(8-start.length-end.length).fill('0'),...end];
  return expanded.slice(0,4).join(':')+'::/64';
}

export const judgeGreeting="Welcome to FixLoop's automated judge line. You are the plumber. Use a fictional quote for the kitchen sink repair. What is the full price with parts and labor?";
const assets=new Map<string,readonly [string,string]>([
  ['/judge',['judge.html','text/html; charset=utf-8']],
  ['/judge.css',['judge.css','text/css']],
  ['/judge.js',['judge.js','text/javascript']],
  ['/judge-logo.svg',['logo.svg','image/svg+xml']]
] as const);
const expired=()=>new Fault('This review is unavailable. Use the latest code from the active call.',403);
type Decision='approve'|'decline';
type Review={
  version:number; amountCents:number; previousCents:number|null; until:number;
  live:()=>boolean; commit:(decision:Decision)=>void;
};

// Ephemeral capabilities. Neither the phone code nor the browser capability
// identifies a real case. Neither can be used on the owner endpoint.
export class JudgeRooms {
  private invitations=new Map<string,{ticket:string;until:number}>();
  private codes=new Map<string,Review>();
  private paired=new Map<string,Review>();
  private failures=new Map<string,{count:number;until:number}>();
  // Retire each issued number for the full pairing lifetime, even after use.
  private issued=new Map<string,{until:number}>();
  constructor(private proxies:Set<string>){
    if(!proxies.size) throw new Error('Judge mode requires TRUSTED_PROXY_IPS for per-client pairing limits.');
  }

  private expire(){
    const now=Date.now();
    for(const map of [this.invitations,this.codes,this.paired,this.failures,this.issued])
      for(const [key,item] of map) if(item.until<=now) map.delete(key);
  }
  invite(sid:string){
    this.expire();
    const existing=this.invitations.get(sid);
    if(existing) return existing.ticket;
    const ticket=randomUUID();
    this.invitations.set(sid,{ticket,until:Date.now()+60000});
    return ticket;
  }
  connect(sid:string,ticket:string,service:Service,live:()=>boolean,announce:(text:string)=>void){
    this.expire();
    if(this.invitations.get(sid)?.ticket!==ticket) throw expired();
    this.invitations.delete(sid);
    const deadline=Date.now()+judgeLimitMs;
    const session=service.isolated();
    const id=session.store.create(null,true);
    let current:Review|undefined;
    const revoke=()=>{
      if(!current) return;
      for(const map of [this.codes,this.paired])
        for(const [key,review] of map) if(review===current) map.delete(key);
      current=undefined;
    };
    const offer=(state:State)=>{
      revoke();
      if(Date.now()>=deadline||state.status!=='pending'||!state.amountCents) throw expired();
      const {version,amountCents}=state;
      const previousCents=state.events.findLast(e=>(e.type==='quoted'||e.type==='corrected')&&e.version<version&&e.amountCents!==amountCents)?.amountCents??null;
      let code:string;
      this.expire();
      do { code=String(randomInt(10000000,100000000)); } while(this.issued.has(code));
      this.issued.set(code,{until:Date.now()+120000});
      const review:Review={version,amountCents,previousCents,until:Math.min(deadline,Date.now()+120000),live,
        commit:decision=>{
          if(!live()||current!==review||review.until<=Date.now()) throw expired();
          const latest=session.store.read(id).state;
          if(latest.status!=='pending'||latest.amountCents!==amountCents||latest.version!==version) throw expired();
          const result=session.decision(id,randomUUID(),version,decision);
          revoke();
          announce('The owner '+result.state.status+' the '+price(amountCents)+' quote. This simulation is complete. No payment or visit was arranged.');
        }};
      current=review;
      this.codes.set(code,review);
      const digits=code.split('').join(', ');
      return 'You confirmed '+price(amountCents)+'. Enter review code '+digits+' on the judge page. Again, '+digits+'. Stay on this call for the decision.';
    };
    return {session,id,revoke,offer};
  }

  async web(req:IncomingMessage,res:ServerResponse,origin:string){
    const path=req.url??'';
    if(req.headers.host!==new URL(origin).host||req.headers['sec-fetch-site']==='cross-site'&&req.method==='POST'||
      (req.headers.origin&&req.headers.origin!==origin)) throw expired();
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'");
    const asset=assets.get(path);
    if(req.method==='GET'&&asset){
      const bytes=await readFile(new URL('../public/'+asset[0],import.meta.url));
      res.writeHead(200,{'Content-Type':asset[1]}).end(bytes);
      return;
    }
    if(req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']?.split(';')[0]!=='application/json')
      throw expired();
    let data;
    try { data=JSON.parse(await body(req)); } catch { throw expired(); }
    this.expire();
    const send=(value:object)=>res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(value));
    if(path==='/api/judge/pair'){
      const client=bucket(loginClient(req,this.proxies));
      const attempt=this.failures.get(client)??{count:0,until:Date.now()+60000};
      if(attempt.count>=8)
        throw new Fault('Too many attempts. Wait one minute before trying again.',429);
      const code=data?.code;
      const review=typeof code==='string'&&/^\d{8}$/.test(code)?this.codes.get(code):undefined;
      if(!review||!review.live()){
        if(!this.failures.has(client)&&this.failures.size>=1024)
          this.failures.delete(this.failures.keys().next().value!);
        attempt.count++;
        this.failures.set(client,attempt);
        throw expired();
      }
      this.codes.delete(code);
      const token=randomBytes(32).toString('base64url');
      this.paired.set(token,review);
      const {version,amountCents,previousCents,until}=review;
      send({version,amountCents,previousCents,token,remainingMs:until-Date.now()});
      return;
    }
    if(path==='/api/judge/decision'||path==='/api/judge/status'){
      const key=req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1];
      const review=key?this.paired.get(key):undefined;
      if(!review||!review.live())throw expired();
      if(path==='/api/judge/status'){send({active:true});return;}
      if(data?.version!==review.version||data?.amountCents!==review.amountCents||
         data?.confirmed!==true||!['approve','decline'].includes(data?.decision)) throw expired();
      review.commit(data.decision);
      send({decision:data.decision});
      return;
    }
    throw new Fault('Not found.',404);
  }
}
