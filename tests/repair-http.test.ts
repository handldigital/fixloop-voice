import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import sharp from 'sharp';
import { browser } from '../src/http.js';
import { passwordHash } from '../src/owner.js';
import { Service } from '../src/service.js';
import { Store } from '../src/store.js';
import type { EvidenceSummary } from '../src/evidence.js';
import type { Case } from '../src/coordinator.js';

type Repair = {id:string; revision:number; state:Case; room:boolean; evidence:EvidenceSummary|null};

test('Owner HTTP flow gates repair approval on private evidence review',async t=>{
  const username='operator',password=randomBytes(24).toString('hex');
  const store=new Store(':memory:',username);
  const server=browser(new Service(store),{username,hash:await passwordHash(password)});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();store.close();});
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const origin='http://127.0.0.1:'+address.port;
  const api=origin+'/api/owner/';
  let cookie='',csrf='';
  const request=(path:string,data?:object)=>fetch(api+path,{
    method:data?'POST':'GET',
    headers:{cookie,origin,'content-type':'application/json','x-csrf-token':csrf},
    body:data?JSON.stringify(data):undefined
  });
  async function ok<T>(path:string,data?:object){
    const reply=await request(path,data);
    assert.equal(reply.status,200,path+' '+JSON.stringify(data));
    return await reply.json() as T;
  }
  const read=async(data?:object)=>(await ok<{cases:Repair[]}>('repairs',data)).cases[0]!;
  assert.equal((await request('repairs')).status,401);
  const login=await request('login',{username,password});
  assert.equal(login.status,200);
  cookie=login.headers.get('set-cookie')!.split(';')[0]!;
  const auth=await login.json() as {csrf:string};
  assert.equal((await request('repairs',{action:'start'})).status,403);
  csrf=auth.csrf;

  let current=await read({action:'start'});
  const {id}=current;
  const update=(action:string)=>({id,revision:current.revision,action});
  const turn=async(text:string)=>{current=await read({...update('turn'),text});};
  assert.equal((await request('evidence',update('create'))).status,409);
  await turn('My kitchen sink is leaking in Unit 4B.');
  await turn('It is a small, contained drip.');
  await turn('Yes, request a quote.');
  assert.equal(current.state.role,'plumber');

  const offer='v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';
  const {room}=await ok<{room:string}>('supervision',{...update('create'),consent:true,offer});
  assert.equal((await read()).room,true);
  assert.equal((await request('evidence',update('create'))).status,409);
  assert.equal((await request('repairs',{...update('turn'),text:'$180'})).status,409);
  await ok('supervision',{action:'end',room});
  assert.equal((await read()).room,false);

  const share=await ok<{path:string;evidence:EvidenceSummary}>('evidence',update('create'));
  assert.equal((await read()).evidence?.status,'requested');
  const requestId=share.evidence.requestId;
  const imageURL=api+'evidence/'+id+'/'+requestId;
  const photo=await sharp({create:{width:80,height:60,channels:3,background:'#009999'}}).webp().toBuffer();
  const upload=await fetch(origin+'/api/evidence',{method:'POST',
    headers:{origin,'content-type':'image/webp','x-upload-token':share.path.split('#')[1]!},
    body:new Uint8Array(photo)});
  assert.equal(upload.status,201);
  assert.equal((await read()).evidence?.status,'uploaded');
  assert.equal((await fetch(imageURL)).status,401);
  const image=await fetch(imageURL,{headers:{cookie}});
  assert.equal(image.status,200);
  assert.equal(image.headers.get('cache-control'),'no-store');
  assert.equal(image.headers.get('content-type'),'image/jpeg');
  assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).format,'jpeg');

  const stale={...update('review'),requestId,decision:'accept'};
  await turn('$180');
  await turn('Actually, make that $280.');
  await turn('Yes, I confirm $280.');
  assert.equal(current.state.role,'owner');
  assert.equal(current.state.quote.amountCents,28000);
  assert.equal((await request('repairs',{...update('turn'),text:'Approve'})).status,409);
  assert.equal((await read()).state.quote.status,'pending');
  assert.equal((await request('evidence',stale)).status,409);
  const approvedPhoto=await ok<EvidenceSummary>('evidence',{...update('review'),requestId,decision:'accept'});
  assert.equal(approvedPhoto.status,'accepted');
  current=await read();
  assert.equal(current.state.quote.status,'pending');
  await turn('Approve');
  assert.equal(current.state.quote.status,'pending');
  await turn('Yes, confirm.');
  assert.equal(current.state.role,'schedule');
  assert.equal(current.state.quote.status,'approved');
  await turn('Tomorrow morning.');
  await turn('Yes, book it.');
  await turn('Repair completed.');
  assert.equal(current.state.status,'active');
  await turn('The leak is fixed.');
  assert.equal(current.state.outcome,'resolved');
  assert.equal(current.state.status,'complete');
  await ok('logout',{});
  assert.equal((await fetch(imageURL,{headers:{cookie}})).status,401);
});
