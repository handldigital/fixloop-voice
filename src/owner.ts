import {randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {isIP, SocketAddress} from 'node:net';
import type {IncomingMessage, ServerResponse} from 'node:http';
import {Fault} from './domain.js';
import {body, fail} from './http.js';
import {summarize} from './summary.js';
import type {Service} from './service.js';
import {readFile} from 'node:fs/promises';

export type Credentials = {username:string; hash:string};
export type Handler = (req:IncomingMessage,res:ServerResponse)=>Promise<void>;
const nonce = () => randomBytes(32).toString('base64url');
const lifetime = 8 * 3600_000;
const idle = 30 * 60_000;
const assets = new Map([
  ['/owner/supervision.html','text/html; charset=utf-8'], ['/owner/supervision.css','text/css'], ['/owner/supervision.js','text/javascript'],
  ['/owner/mic.js','text/javascript'], ['/owner/repairs','text/html; charset=utf-8'], ['/owner/repairs.js','text/javascript'], ['/owner/repairs.css','text/css'],
  ['/owner','text/html; charset=utf-8'], ['/owner/','text/html; charset=utf-8'],
  ['/owner/app.js','text/javascript'], ['/owner/style.css','text/css'], ['/owner/logo.svg','image/svg+xml']
]);

function derive(password:string,salt:string) {
  return new Promise<Buffer>((resolve,reject) => {
    scrypt(password,salt,32,{N:131072,r:8,p:1,maxmem:160*1024*1024},(err,key)=>err ? reject(err) : resolve(key));
  });
}
export async function passwordHash(password:string) {
  if (password.length<16 || password.length>256) throw new Error('Use a password of 16–256 characters.');
  const salt = nonce();
  return 's1.'+salt+'.'+(await derive(password,salt)).toString('base64url');
}
export function config(username?:string,hash?:string):Credentials|undefined {
  if (!username && !hash) return;
  if (!username || !/^[a-zA-Z0-9@._+-]{1,100}$/.test(username) ||
      !hash || !/^s1\.[\w-]{43}\.[\w-]{43}$/.test(hash)) throw new Error('Invalid owner login configuration.');
  return {username, hash};
}
type Session = {csrf:string; issued:number; last:number};
function addressKey(input:string) {
  if(isIP(input)===4) return input;
  if(isIP(input)!==6||input.includes('%')) return;
  const canonical=new SocketAddress({address:input,family:'ipv6'}).address;
  return canonical.replace(/^::ffff:/,'');
}
export function loginClient(req:IncomingMessage,proxies:Set<string>) {
  const peer=addressKey(req.socket.remoteAddress??'')??'unknown';
  const forwarded=req.headers['x-forwarded-for'];
  // The sole trusted hop must append its immediate client's IP or overwrite
  // the header. A caller can supply anything to the left of that address.
  if(!proxies.has(peer)||typeof forwarded!=='string') return peer;
  return addressKey(forwarded.split(',').at(-1)!.trim())??peer;
}

export function proxyAddresses(trustedProxies:string[]){
  return new Set(trustedProxies.map(value=>{
    const address=addressKey(value.trim());
    if(!address) throw new Error('TRUSTED_PROXY_IPS must contain exact IP addresses.');
    return address;
  }));
}

export function ownerRoutes(service:Service, credentials?:Credentials, origin?:string, now=Date.now, trustedProxies:string[]=[]) {
  const secure = origin !== undefined;
  const name = secure ? '__Host-fixloop' : 'fixloop_local';
  const sessions = new Map<string,Session>();
  let lastActivity=now();
  function activity(){
    const at=now();
    let ownerSessions=0;
    for(const s of sessions.values())if(at-s.issued<lifetime&&at-s.last<idle)ownerSessions++;
    return {ownerSessions,lastActivity};
  }
  const proxies=proxyAddresses(trustedProxies);
  const failures=new Map<string,{until:number;count:number}>();
  // Serialize memory-intensive scrypt work, with one outstanding check per IP.
  const checking=new Set<string>();
  let previousHash=Promise.resolve();
  function cookie(token:string) {
    return name+'='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+(token?lifetime/1000:0)+(secure?'; Secure':'');
  }
  function detail(user:string,id:string) {
    const {context,...call} = service.store.owned(user,id);
    return {...call,summary:summarize(call.state,context)};
  }
  const {monitor}=service.store.repairs;
  function monitorSession(req:IncomingMessage) {
    if(!monitor || !origin || req.headers.origin!==origin || req.headers.host!==new URL(origin).host) return;
    const token=req.headers.cookie?.split(/; */).find(c=>c.startsWith(name+'='))?.slice(name.length+1) || '';
    const s=sessions.get(token);
    if(s && now()-s.issued<lifetime && now()-s.last<idle) return token;
  }
  const handler:Handler=async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'");
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    const send=async(data:unknown)=>{
      try{
        await service.store.flush();
        res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(data));
      }catch(error){fail(res,error);}
    };
    try {
      await service.store.flush();
      const expected = origin || 'http://'+req.headers.host;
      const url = new URL(req.url!,expected);
      const path = url.pathname;
      const roomPath='/api/owner/supervision';
      if(secure && (path.startsWith(roomPath)||path.startsWith('/owner/supervision'))) throw new Fault('Local rehearsal only.',404);
      if (path==='/owner/repairs'||path==='/owner/supervision.html') res.setHeader('Permissions-Policy','camera=(), microphone=(self), geolocation=()');
      const post = req.method === 'POST';
      if (url.origin!==expected || (origin && req.headers.host !== new URL(origin).host) ||
          (post && req.headers.origin!==expected) || (req.headers.origin && req.headers.origin!==expected) ||
          (req.headers['sec-fetch-site']==='cross-site' && path.startsWith('/api/'))) throw new Fault('Origin rejected.',403);
      if(monitor && req.method==='GET' && ['/owner/monitor.html','/owner/monitor.js','/owner/voice-sdk.js'].includes(path)){
        const html=path.endsWith('.html');
        if(html) {
          res.setHeader('Permissions-Policy','camera=(), microphone=(self), geolocation=()');
          res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' data: wss://*.twilio.com https://*.twilio.com; media-src 'self' blob: data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'");
        }
        const src=path==='/owner/voice-sdk.js'?'../node_modules/@twilio/voice-sdk/dist/twilio.min.js':'../public/'+path.slice(7);
        const bytes=await readFile(new URL(src,import.meta.url));
        res.writeHead(200,{'Content-Type':html?'text/html; charset=utf-8':'text/javascript'}).end(bytes);
        return;
      }
      const mime = assets.get(path);
      if (!post && req.method === 'GET' && mime) {
        const file = path==='/owner/repairs' ? 'repairs.html' : path==='/owner' || path==='/owner/' ? 'index.html' : path.slice('/owner/'.length);
        const bytes=await readFile(new URL('../public/'+file,import.meta.url));
        res.writeHead(200,{'Content-Type':mime}).end(bytes);
        return;
      }
      if (!credentials) throw new Fault('Owner sign-in is not configured.',503);
      if (req.method!=='GET' && !post) throw new Fault('Method not allowed.',405);
      if (post && req.headers['content-type']?.split(';')[0]!=='application/json') throw new Fault('Expected JSON.',415);
      const user=credentials.username;
      const token=req.headers.cookie?.split(/; */).find(c=>c.startsWith(name+'='))?.slice(name.length+1) || '';
      const timestamp=now();
      for (const [key,s] of sessions) {
        if (timestamp-s.issued>=lifetime || timestamp-s.last>=idle) { monitor?.logout(key); sessions.delete(key); }
      }
      if (post && path==='/api/owner/login') {
        const input = JSON.parse(await body(req));
        const client=loginClient(req,proxies);
        const at=now();
        for(const [ip,bucket] of failures) if(bucket.until<=at) failures.delete(ip);
        const bucket=failures.get(client)??{until:at+60000,count:0};
        if(bucket.count>=8||checking.has(client)||checking.size>=4||(!failures.has(client)&&failures.size>=4096)){
          const delay=bucket.count>=8?Math.ceil((bucket.until-at)/1000):1;
          res.setHeader('Retry-After',String(delay));
          throw new Fault('Too many sign-in attempts. Try again later.',429);
        }
        bucket.count++;
        failures.set(client,bucket);
        if (typeof input?.password!=='string' || input.password.length>256) throw new Fault('Invalid sign-in.',401);
        const [,salt,hash] = credentials.hash.split('.');
        checking.add(client);
        try {
          const work=previousHash.then(()=>derive(input.password,salt!));
          previousHash=work.then(()=>{},()=>{});
          const matches=timingSafeEqual(await work,Buffer.from(hash!,'base64url'));
          if (!matches || input.username!==user) throw new Fault('Invalid sign-in.',401);
        } finally { checking.delete(client); }
        failures.delete(client);
        monitor?.logout(token);
        sessions.delete(token);
        if (sessions.size>=50) {
          const key=sessions.keys().next().value!;
          monitor?.logout(key);
          sessions.delete(key);
        }
        const sid=nonce(), csrf=nonce();
        lastActivity=timestamp;
        sessions.set(sid,{issued:timestamp,last:timestamp,csrf});
        res.setHeader('Set-Cookie',cookie(sid));
        return send({owner:user,csrf});
      }
      const {supervision,repairs,evidence}=service.store;
      if(post && path===roomPath+'/guest') return send(await supervision.guest(JSON.parse(await body(req))));
      const session=sessions.get(token);
      if (!session) throw new Fault('Sign in to review calls.',401);
      if (post && session.csrf!==req.headers['x-csrf-token']) throw new Fault('Refresh the page to continue.',403);
      // Polling a queue must not extend the lifetime of an unattended session.
      if (post && path!==roomPath) session.last=lastActivity=timestamp;
      if(monitor && path==='/api/owner/monitor') {
        if(!post) return send(monitor.status(user));
        const data=JSON.parse(await body(req));
        if(monitorSession(req)!==token) throw new Fault('Sign in to continue.',401);
        return send(monitor.command(user,token,data));
      }
      if(post && (path===roomPath||path==='/api/owner/evidence')){
        const data=JSON.parse(await body(req));
        if(sessions.get(token)!==session || now()-session.issued>=lifetime || now()-session.last>=idle)
          throw new Fault('Sign in to continue.',401);
        if(path===roomPath) return send(await supervision.owner(user,data));
        if(typeof data?.id!=='string'||!Number.isSafeInteger(data.revision)) throw new Fault('Select a repair.');
        if(supervision.active(user,data.id)) throw new Fault('Close the room first.',409);
        repairs.checkEvidence(user,data.id,data.revision);
        if(data.action==='create') return send(evidence.create(user,data.id));
        if(data.action==='review'&&typeof data.requestId==='string'&&['accept','reject'].includes(data.decision))
          return send(evidence.review(user,data.id,data.requestId,data.decision));
        throw new Fault('Unknown evidence action.');
      }
      const photo=path.match(/^\/api\/owner\/evidence\/([a-f0-9-]{36})\/([a-f0-9-]{36})$/);
      if(!post && photo) {
        const image=evidence.image(user,photo[1]!,photo[2]!);
        res.writeHead(200,{'Content-Type':'image/jpeg','Cross-Origin-Resource-Policy':'same-origin'}).end(image);
        return;
      }
      if (!post && path==='/api/owner/session') return send({owner:user,csrf:session.csrf});
      if (post && path==='/api/owner/logout') {
        monitor?.logout(token);
        supervision.closeAll(user);
        sessions.delete(token);
        res.setHeader('Set-Cookie',cookie(''));
        return send({});
      }
      if (path==='/api/owner/repairs') {
        const result=(list:ReturnType<typeof repairs.list>)=>send({...list,local:!secure,
          cases:list.cases.map(c=>({...c,room:supervision.active(user,c.id)}))});
        if (!post) return result(repairs.list(user));
        const data=JSON.parse(await body(req));
        if (sessions.get(token)!==session || now()-session.issued>=lifetime || now()-session.last>=idle)
          throw new Fault('Sign in to continue.',401);
        const allowed=()=>typeof data?.id!=='string'||!supervision.active(user,data.id);
        if(!allowed()) throw new Fault('End the live room before editing this repair.',409);
        return result(await repairs.action(user,data,allowed));
      }
      if (!post && path==='/api/owner/calls') return send(service.store.queue(user,url.searchParams.get('before')));
      const match=path.match(/^\/api\/owner\/calls\/([a-f0-9-]{36})(\/decision)?$/);
      if (match && post===!!match[2]) {
        const id=match[1]!;
        if (post) {
          const data=JSON.parse(await body(req));
          if (sessions.get(token)!==session || now()-session.issued>=lifetime || now()-session.last>=idle)
            throw new Fault('Sign in to review calls.',401);
          if (typeof data?.requestId!=='string' || !Number.isSafeInteger(data.version) ||
              !Number.isSafeInteger(data.amountCents) || !['approve','decline'].includes(data.decision))
            throw new Fault('Check the decision, version and amount.');
          service.store.owned(user,id);
          service.decision(id,data.requestId,data.version,data.decision,{name:user,amountCents:data.amountCents});
        }
        return send(detail(user,id));
      }
      throw new Fault('Route unavailable.',404);
    } catch(err) { fail(res,err instanceof SyntaxError?new Fault('Invalid JSON.'):err); }
  };
  return Object.assign(handler,{monitorSession,activity});
}
