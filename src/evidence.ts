import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {Records,transaction,remote,type Database} from './records.js';
import sharp from 'sharp';
import { Fault } from './domain.js';

export type EvidenceSummary = {
  requestId:string;
  status:'requested'|'uploaded'|'accepted'|'rejected'|'expired';
  expiresAt:number;
  uploadedAt:number|null;
  reviewedAt:number|null;
}

const minute = 60000;
const maxBytes = 5*1024*1024;
const maxAttempts = 5;
const mime = new Map([
  ['/evidence',['evidence.html','text/html; charset=utf-8']],
  ['/evidence.css',['evidence.css','text/css']],
  ['/evidence.js',['evidence.js','text/javascript']]
]);
const digest = (value:string)=>createHash('sha256').update(value).digest('hex');
const gone = ()=>new Fault('This upload link is unavailable. Ask for a new link.',410);
const changed = ()=>new Fault('This photo has changed or expired. Refresh the repair.',409);

async function readPhoto(req:IncomingMessage) {
  if(Number(req.headers['content-length'])>maxBytes) throw new Fault('Choose a photo under 5 MB.',413);
  const chunks:Buffer[]=[];
  let length=0;
  const timer=setTimeout(()=>req.destroy(),30000);
  try {
    for await(const chunk of req.iterator({destroyOnReturn:false})){
      length+=chunk.length;
      if(length>maxBytes) throw new Fault('Choose a photo under 5 MB.',413);
      chunks.push(chunk);
    }
  } finally {clearTimeout(timer);}
  if(!length) throw new Fault('Select a photo first.');
  return Buffer.concat(chunks,length);
}

// Sniff the raster signature before invoking a decoder. Never forward the
// original bytes, embedded location, original filename or any EXIF data.
async function sanitize(photo:Buffer,declared:string) {
  const kind=photo.subarray(0,3).toString('hex')==='ffd8ff'?'jpeg'
    :photo.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'png'
    :photo.toString('ascii',0,4)==='RIFF'&&photo.toString('ascii',8,12)==='WEBP'?'webp':null;
  if(!kind||'image/'+kind!==declared) throw new Fault('Choose a valid JPEG, PNG or WebP image.',415);
  try {
    const image=sharp(photo,{limitInputPixels:20_000_000,failOn:'warning'});
    const meta=await image.metadata();
    if(meta.format!==kind || (meta.pages??1)!==1 || meta.width>10000 || meta.height>10000)
      throw new Error('Unsupported dimensions.');
    return await image.rotate().resize(1440,1440,{fit:'inside',withoutEnlargement:true})
      .flatten({background:'#ffffff'}).toColourspace('srgb').jpeg({quality:82})
      .timeout({seconds:5}).toBuffer();
  } catch {
    throw new Fault('Use a single still photo up to 20 megapixels.',422);
  }
}

// One link, one photo and one human review. No business decision is implied.
type Photo=EvidenceSummary & {repair:string;owner:string;token:string|null;attempts:number;created:number;photo:Uint8Array|null};
export class Evidence {
  private photos:Records<Photo>;
  private cases:Records<{id:string;owner:string;data:string}>;
  private requestsLog:Records<{id:string;owner:string;repair:string;created:number}>;
  private active=0;
  private requests=0;
  private reset=0;
  constructor(private db:Database,private now=Date.now){
    this.photos=new Records(db,'repair_evidence',['repair']);
    this.cases=new Records(db,'repairs',['id']);
    this.requestsLog=new Records(db,'repair_evidence_requests',['id']);
    if(!remote(db))db.exec(`
      CREATE TABLE IF NOT EXISTS repair_evidence (
        repair TEXT PRIMARY KEY, owner TEXT NOT NULL, requestId TEXT NOT NULL UNIQUE,
        token TEXT UNIQUE, status TEXT NOT NULL, created INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL, uploadedAt INTEGER, reviewedAt INTEGER,
        attempts INTEGER NOT NULL, photo BLOB,
        FOREIGN KEY(repair) REFERENCES repairs(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS expire_evidence ON repair_evidence(expiresAt);
      CREATE TABLE IF NOT EXISTS repair_evidence_requests (
        owner TEXT NOT NULL, repair TEXT NOT NULL, created INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evidence_requests_window ON repair_evidence_requests(created);
    `);
    if(!remote(db)&&!db.prepare('PRAGMA table_info(repair_evidence_requests)').all().some(x=>x.name==='id')){
      db.exec('ALTER TABLE repair_evidence_requests ADD COLUMN id TEXT; CREATE UNIQUE INDEX IF NOT EXISTS evidence_request_id ON repair_evidence_requests(id)');
    }
    this.purge();
  }
  purge(){
    const now=this.now();
    if(remote(this.db)){
      for(const row of this.photos.all()){
        if(row.expiresAt<=now&&(row.token||row.photo||row.status==='uploaded'||row.status==='requested'))this.photos.put({...row,token:null,photo:null,
          status:row.status==='requested'||row.status==='uploaded'?'expired':row.status});
      }
      for(const row of this.requestsLog.all())if(row.created<=now-60*minute)this.requestsLog.remove(row.id);
      return;
    }
    // Expire bytes and tokens. Keep the review result for the activity history.
    this.db.prepare(`UPDATE repair_evidence SET token=NULL,photo=NULL,
      status=CASE WHEN status IN ('requested','uploaded') THEN 'expired' ELSE status END
      WHERE expiresAt<=? AND (token IS NOT NULL OR photo IS NOT NULL)`).run(now);
    this.db.prepare('DELETE FROM repair_evidence_requests WHERE created<=?').run(now-60*minute);
  }
  private repair(owner:string,id:string){
    if(typeof owner!=='string'||typeof id!=='string'||!owner||!id) throw new Fault('Specify a repair.');
    const row=this.cases.get(id);
    if(!row||row.owner!==owner) throw new Fault('Unknown repair.',404);
    return JSON.parse(String(row.data)).state.status;
  }
  status(owner:string,id:string):EvidenceSummary|null {
    this.repair(owner,id);
    this.purge();
    const row=this.photos.get(id);
    if(!row||row.owner!==owner)return null;
    const {requestId,status,expiresAt,uploadedAt,reviewedAt}=row;
    return {requestId,status,expiresAt,uploadedAt,reviewedAt};
  }
  create(owner:string,id:string){
    const now=this.now(),token=randomBytes(32).toString('base64url'),requestId=randomUUID();
    transaction(this.db,()=>{
      if(this.repair(owner,id)!=='active') throw new Fault('Photo requests need an active repair.',409);
      const existing=this.status(owner,id);
      if(existing?.status==='uploaded'||(existing?.status==='accepted'&&existing.expiresAt>now))
        throw new Fault('This repair already has a photo.',409);
      const recent=this.requestsLog.all().filter(r=>r.owner===owner);
      if(recent.length>=30||recent.filter(r=>r.repair===id).length>=5)
        throw new Fault('Photo request limit reached. Please try again later.',429);
      this.requestsLog.put({id:requestId,owner,repair:id,created:now});
      this.photos.put({repair:id,owner,requestId,token:digest(token),status:'requested',created:now,
        expiresAt:now+15*minute,attempts:0,photo:null,uploadedAt:null,reviewedAt:null});
    });
    return {path:'/evidence#'+token,evidence:this.status(owner,id)!};
  }
  review(owner:string,id:string,requestId:string,decision:'accept'|'reject'){
    if(!['accept','reject'].includes(decision)||typeof requestId!=='string') throw new Fault('Choose accept or reject.');
    this.repair(owner,id);
    const now=this.now();
    transaction(this.db,()=>{
      const row=this.photos.get(id);
      if(!row||row.owner!==owner||row.requestId!==requestId||row.status!=='uploaded'||row.expiresAt<=now)throw changed();
      this.photos.put({...row,status:decision==='accept'?'accepted':'rejected',reviewedAt:now,photo:decision==='accept'?row.photo:null});
    });
    return this.status(owner,id)!;
  }
  image(owner:string,id:string,requestId:string){
    this.repair(owner,id);
    if(typeof requestId!=='string') throw changed();
    const row=this.photos.get(id);
    if(!row?.photo||row.owner!==owner||row.requestId!==requestId||row.expiresAt<=this.now()||
      !['uploaded','accepted'].includes(row.status))throw new Fault('Photo unavailable.',404);
    return Buffer.from(row.photo);
  }
  private async upload(req:IncomingMessage){
    const now=this.now();
    if(now>=this.reset){this.requests=0;this.reset=now+minute;}
    if(++this.requests>90||this.active>=2) throw new Fault('Photo service is busy. Try again shortly.',429);
    const origin=req.headers.origin;
    const host=req.headers.host;
    const local=/^(localhost|127\.0\.0\.1):\d+$/.test(host||'');
    if(!host||!origin||(origin!=='https://'+host&&!(local&&origin==='http://'+host))||
      (req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin'))
      throw new Fault('Open your upload link directly.',403);
    const token=req.headers['x-upload-token'];
    if(typeof token!=='string'||!/^[-_a-zA-Z0-9]{43}$/.test(token)) throw gone();
    const key=digest(token);
    const row=transaction(this.db,()=>{
      const current=this.photos.all().find(p=>p.token===key&&p.status==='requested'&&p.attempts<maxAttempts&&p.expiresAt>now);
      if(!current)throw gone();
      this.photos.put({...current,attempts:current.attempts+1});
      return current;
    });
    if(remote(this.db))await this.db.flush();
    if(!row||this.repair(String(row.owner),String(row.repair))!=='active') throw gone();
    const type=req.headers['content-type'];
    if(!type||!['image/jpeg','image/png','image/webp'].includes(type)||req.headers['content-encoding'])
      throw new Fault('Choose JPEG, PNG or WebP.',415);
    this.active++;
    try {
      const photo=await sanitize(await readPhoto(req),type);
      const time=this.now();
      // Recheck expiry, case state and token after async work, including concurrent uploads.
      if(this.repair(String(row.owner),String(row.repair))!=='active') throw gone();
      transaction(this.db,()=>{
        const latest=this.photos.get(row.repair);
        if(!latest||latest.token!==key||latest.status!=='requested'||latest.expiresAt<=time)throw gone();
        this.photos.put({...latest,photo,uploadedAt:time,expiresAt:time+24*60*minute,token:null,status:'uploaded'});
      });
      if(remote(this.db))await this.db.flush();
    } finally {this.active--;}
  }
  async public(req:IncomingMessage,res:ServerResponse):Promise<boolean>{
    const path=req.url||'';
    const asset=mime.get(path);
    if(!asset&&path!=='/api/evidence') return false;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    if(asset) {
      if(req.method!=='GET') throw new Fault('Method unavailable.',405);
      const data=await readFile(new URL('../public/'+asset[0],import.meta.url));
      res.writeHead(200,{'Content-Type':asset[1]!}).end(data);
    } else {
      if(req.method!=='POST') throw new Fault('Method unavailable.',405);
      try {await this.upload(req);}
      catch(err){if(!req.complete)res.setHeader('Connection','close');throw err;}
      res.writeHead(201,{'Content-Type':'application/json'}).end('{"received":true}');
    }
    return true;
  }
}
