import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { Fault } from '../src/domain.js';
import { Evidence } from '../src/evidence.js';
import { Repairs } from '../src/repairs.js';

const person='operator';
async function setup(t:TestContext){
  let time=100000000;
  const db=new DatabaseSync(':memory:');
  const repairs=new Repairs(db);
  await repairs.action(person,{action:'start'});
  const id=repairs.list(person).cases[0]!.id;
  const store=new Evidence(db,()=>time);
  const server=createServer(async(req,res)=>{
    try{
      if(!await store.public(req,res)) res.writeHead(404).end();
    } catch (error) {
      res.writeHead(error instanceof Fault ? error.status : 500).end();
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();db.close();});
  const address=server.address();
  assert(address&&typeof address!=='string');
  const base='http://127.0.0.1:'+address.port;
  const photo=await sharp({create:{width:80,height:40,channels:3,background:'#009999'}})
    .withMetadata({orientation:6}).png().toBuffer();
  const post=async(path:string,body:Buffer=photo,type='image/png',origin=base)=>
    (await fetch(base+'/api/evidence',{method:'POST',body:new Uint8Array(body),
      headers:{'content-type':type,'x-upload-token':path.split('#')[1]!,origin}})).status;
  return {store,db,id,base,post,photo,advance:(minutes:number)=>{time+=minutes*60000;}};
}

test('One scoped link allows one photo and one review, no repair mutation',async t=>{
  const {store,db,id,post,advance}=await setup(t);
  assert.equal(store.status(person,id),null);
  const {path,evidence:{requestId}}=store.create(person,id);
  assert.match(path,/^\/evidence#[-_a-zA-Z0-9]{43}$/);
  assert.notEqual(db.prepare('SELECT token FROM repair_evidence').get()!.token,path.split('#')[1]);
  assert.throws(()=>store.review(person,id,requestId,'accept'),{status:409});
  assert.deepEqual((await Promise.all([post(path),post(path)])).sort(),[201,410]);
  assert.equal(store.status(person,id)?.status,'uploaded');
  assert.equal(await post(path),410);
  assert.throws(()=>store.create(person,id),{status:409});
  assert.throws(()=>store.status('someone',id),{status:404});
  assert.throws(()=>store.image('someone',id,requestId),{status:404});
  assert.throws(()=>store.review('someone',id,requestId,'reject'),{status:404});
  const meta=await sharp(store.image(person,id,requestId)).metadata();
  assert.equal(meta.format,'jpeg');
  assert.equal(meta.width,40);
  assert.equal(meta.height,80);
  assert.equal(meta.exif,undefined);
  assert.equal(store.review(person,id,requestId,'accept').status,'accepted');
  assert.throws(()=>store.review(person,id,requestId,'reject'),{status:409});
  assert.equal(db.prepare('SELECT revision FROM repairs').get()!.revision,0);
  advance(1440);
  store.purge();
  assert.throws(()=>store.image(person,id,requestId),{status:404});
  assert.equal(db.prepare('SELECT photo FROM repair_evidence').get()!.photo,null);
});

test('Replace, reject, retry and expire the links without stale decisions',async t=>{
  const {store,db,id,post,advance}=await setup(t);
  const original=store.create(person,id);
  const first=store.create(person,id);
  assert.equal(await post(original.path),410);
  assert.equal(await post(first.path),201);
  assert.equal(store.review(person,id,first.evidence.requestId,'reject').status,'rejected');
  assert.equal(db.prepare('SELECT photo FROM repair_evidence').get()!.photo,null);
  const second=store.create(person,id);
  assert.equal(await post(second.path),201);
  assert.throws(()=>store.review(person,id,first.evidence.requestId,'accept'),{status:409});
  advance(1440);
  assert.equal(store.status(person,id)?.status,'expired');
  const latest=store.create(person,id);
  advance(15);
  assert.equal(await post(latest.path),410);
  assert.equal(store.status(person,id)?.status,'expired');
});

test('Upload page is isolated, rejects wrong origin, bad bytes and too many attempts',async t=>{
  const {store,id,base,post,photo}=await setup(t);
  const {path}=store.create(person,id);
  for(const route of [path,'/evidence.js','/evidence.css']){
    const page=await fetch(base+route);
    assert.equal(page.status,200);
    assert.equal(page.headers.get('cache-control'),'no-store');
    assert.match(page.headers.get('content-security-policy')!,/frame-ancestors 'none'/);
    assert(!(await page.text()).includes(path.split('#')[1]!));
  }
  assert.equal((await fetch(base+'/api/evidence')).status,405);
  assert.equal(await post(path,photo,'image/png','https://example.invalid'),403);
  assert.equal(await post(path,Buffer.from('<svg/>')),415);
  assert.equal(await post(path,photo,'image/jpeg'),415);
  assert.equal(await post(path,photo.subarray(0,12)),422);
  assert.equal(await post(path,Buffer.alloc(0)),400);
  assert.equal(await post(path,photo,'text/plain'),415);
  assert.equal(await post(path),410);
  assert.equal(store.status(person,id)?.status,'requested');
});

test('Request limits, inactive repairs and expiry enforced',async t=>{
  const {store,id,db,post,advance}=await setup(t);
  assert.throws(()=>store.create('other',id),{status:404});
  for(let i=0;i<5;i++)store.create(person,id);
  assert.throws(()=>store.create(person,id),{status:429});
  advance(60);
  const {path}=store.create(person,id);
  db.prepare('UPDATE repairs SET data=?').run(JSON.stringify({state:{status:'complete'}}));
  assert.equal(await post(path),410);
  assert.throws(()=>store.create(person,id),{status:409});
});

test('Reject declared and streamed oversize uploads before decoding',async t=>{
  const {store,id,base}=await setup(t);
  const {path}=store.create(person,id);
  const {request}=await import('node:http');
  for(const declared of [true,false]){
    const req=request(base+'/api/evidence',{method:'POST',headers:{
      'content-type':'image/jpeg','x-upload-token':path.split('#')[1]!,origin:base,
      ...(declared?{'content-length':5*1024*1024+1}:{})}});
    const response=once(req,'response');
    if(declared)req.flushHeaders();
    else req.write(Buffer.alloc(5*1024*1024+1));
    const [reply]=await response;
    assert.equal(reply.statusCode,413);
    reply.resume();
    req.destroy();
  }
});
