import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {ownerRoutes,config,passwordHash} from '../src/owner.js';
import {Service} from '../src/service.js';
import {Store} from '../src/store.js';
import {summarize,supportedScope} from '../src/summary.js';

function connected(store:Store) {
  const call=randomUUID();
  return store.connect(call,store.invite(call));
}
test('owner sessions are scoped, paginated, expiring and protected against cross-site writes',async t=>{
  const store=new Store(':memory:','north');
  const svc=new Service(store);
  const ids=Array.from({length:32},()=>connected(store));
  const id=ids[0]!;
  await svc.speech(id,'one','$180');
  await svc.speech(id,'two','yes');
  const password=randomBytes(24).toString('hex');
  let now=Date.now();
  const auth=config('north',await passwordHash(password));
  const routes=ownerRoutes(svc,auth,undefined,()=>now);
  assert.equal(routes.activity().ownerSessions,0);
  const server=createServer(routes);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();store.close();});
  const address=server.address();
  assert.ok(address && typeof address!=='string');
  const host='http://127.0.0.1:'+address.port;
  let cookie='', csrf='';
  function api(path:string, data?:object, origin=host) {
    return fetch(host+'/api/owner/'+path,{
      method:data?'POST':'GET',headers:{cookie,origin,'content-type':'application/json','x-csrf-token':csrf},
      body:data?JSON.stringify(data):undefined
    });
  }
  assert.equal((await api('calls')).status,401);
  assert.equal((await api('login',{username:'north',password},'https://wrong.example')).status,403);
  const login=await api('login',{username:'north',password});
  assert.equal(login.status,200);
  assert.equal(routes.activity().ownerSessions,1);
  cookie=login.headers.get('set-cookie')!.split(';')[0]!;
  csrf=(await login.json() as {csrf:string}).csrf;
  const first=await (await api('calls')).json() as {calls:{id:string}[];next:string};
  const second=await (await api('calls?before='+first.next)).json() as typeof first;
  assert.equal(first.calls.length,30);
  assert.equal(second.calls.length,2);
  assert.equal(new Set([...first.calls,...second.calls].map(x=>x.id)).size,32);
  assert.equal((await api('calls?before=invalid')).status,400);
  assert.equal(store.queue('south').calls.length,0);
  assert.throws(()=>store.owned('south',id));
  assert.throws(()=>svc.decision(id,'bad',1,'approve',{name:'south',amountCents:18000}));
  assert.equal(store.owned('north',id).state.status,'pending');
  const path='calls/'+id;
  const item=await (await api(path)).text();
  assert.doesNotMatch(item,/ownerToken|ticket|call_id/);
  now+=31*60*1000;
  assert.equal((await api(path+'/decision',{version:1,amountCents:18000,decision:'approve',requestId:'late'})).status,401);
  assert.equal(store.owned('north',id).state.status,'pending');
});

test('scope model cannot invent figures and uses only latest evidence at confirmation',async t=>{
  const db=new Store(':memory:','north');
  t.after(()=>db.close());
  const quotes:string[]=[];
  const service=new Service(db,async()=>true,async text=>{quotes.push(text);return 'TAX';});
  const id=connected(db);
  for (const text of ['$180','$280 including parts and labor','$280 including tax','yes'])
    await service.speech(id,randomUUID(),text);
  assert.deepEqual(quotes,['$280 including tax']);
  let detail=db.owned('north',id);
  assert.equal(detail.context,'The contractor included tax.');
  assert.match(summarize(detail.state,detail.context).text,/\$180 to \$280/);
  await service.speech(id,'update','$325');
  await service.speech(id,'again','yes');
  detail=db.owned('north',id);
  assert.equal(detail.context,null);
  assert.equal(summarize(detail.state,detail.context).source,'facts');
  assert.equal(supportedScope('$280 including tax','APPROVE $900'),null);
  assert.equal(supportedScope('$280 including tax','PARTS_LABOR'),null);
  assert.equal(supportedScope('$280 including tax, actually $340','TAX'),null);
});
test('confirmation with an unexpected new amount still needs model validation',async t=>{
  const db=new Store();
  t.after(()=>db.close());
  const id=db.create();
  const service=new Service(db,async text=>text==='$180');
  await service.speech(id,'one','$180');
  const second=await service.speech(id,'two','Yes, I confirm $280.');
  assert.equal(second.state.amountCents,null);
  assert.equal(second.state.status,'collecting');
});
