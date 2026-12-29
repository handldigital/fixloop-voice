// Integration checks use an isolated loopback DynamoDB Local table only.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {CreateTableCommand,DeleteTableCommand,DynamoDBClient} from '@aws-sdk/client-dynamodb';
import {DynamoDBDocumentClient,DeleteCommand} from '@aws-sdk/lib-dynamodb';
import {Dynamo} from '../src/dynamo.js';
import {Store} from '../src/store.js';
import {Service} from '../src/service.js';
const port=Number(process.argv[2]);
assert.ok(Number.isInteger(port)&&port>0&&port<=65535,'Supply the local container port.');
const client=new DynamoDBClient({region:'us-east-1',endpoint:'http://127.0.0.1:'+port,
  credentials:{accessKeyId:'local',secretAccessKey:'synthetic'},maxAttempts:1});
const doc=DynamoDBDocumentClient.from(client);
const table='voice-test-'+randomUUID();
await client.send(new CreateTableCommand({TableName:table,BillingMode:'PAY_PER_REQUEST',
  AttributeDefinitions:[{AttributeName:'pk',AttributeType:'S'},{AttributeName:'sk',AttributeType:'S'}],
  KeySchema:[{AttributeName:'pk',KeyType:'HASH'},{AttributeName:'sk',KeyType:'RANGE'}]}));
const open=async()=>new Store(await Dynamo.open(doc,table),'owner');
try{
  const db=await open();
  const sid='CA'+'a'.repeat(32);
  const ticket=db.invite(sid);
  assert.equal(db.invite(sid),ticket);
  const id=db.connect(sid,ticket);
  const svc=new Service(db);
  await svc.speech(id,'quote','$180');
  const v=(await svc.speech(id,'confirm','yes')).state.version;
  db.endCall(id);
  await db.flush();
  const copy=await open();
  assert.equal(copy.invite(sid),ticket);
  assert.equal(copy.queue('owner').calls.length,1);
  assert.equal(copy.connect(sid,ticket),id);
  const next=new Service(copy);
  assert.equal((await next.speech(id,'quote','$180')).state.status,'pending');
  await assert.rejects(next.speech(id,'quote','$290'),{status:409});
  await next.speech(id,'change','Actually make that $280');
  const corrected=await next.speech(id,'confirm2','yes');
  assert.throws(()=>next.decision(id,'stale',v,'approve',{name:'owner',amountCents:18000}));
  await copy.flush();
  // An old task still holds the exact previous version in its working set.
  svc.decision(id,'old-browser',v,'approve',{name:'owner',amountCents:18000});
  await assert.rejects(db.flush());
  assert.equal(db.healthy,false);
  const current={name:'owner',amountCents:28000};
  next.decision(id,'valid',corrected.state.version,'approve',current);
  await copy.flush();
  const after=await open();
  new Service(after).decision(id,'valid',corrected.state.version,'approve',current);
  const state=after.owned('owner',id).state;
  assert.equal(state.amountCents,28000);
  assert.equal(state.events.filter(x=>x.type==='approved').length,1);
  console.log('PASS DynamoDB recovery, duplicate delivery, stale task fencing, exact corrected approval');
  let c=(await after.repairs.action('owner',{action:'start'})).cases[0]!;
  for(const text of ['My kitchen sink is leaking','contained drip','yes','$180','Actually make that $280','yes'])
    c=(await after.repairs.action('owner',{action:'turn',id:c.id,revision:c.revision,text})).cases[0]!;
  assert.equal(c.state.role,'owner');
  await after.flush();
  const resume=await open();
  assert.equal(resume.repairs.list('owner').cases[0]!.state.quote.amountCents,28000);
  for(const text of ['Approve','Yes'])
    c=(await resume.repairs.action('owner',{id:c.id,revision:c.revision,action:'turn',text})).cases[0]!;
  assert.equal(c.state.outcome,'approved');
  await resume.flush();
  assert.equal((await open()).repairs.list('owner').cases[0]!.state.decisionCents,28000);
  console.log('PASS DynamoDB repair restart before and after two-step owner decision');
  // Force multiple Query pages, then mimic TTL removing one expired chunk first.
  const binary=await Dynamo.open(doc,table);
  const photo=Buffer.alloc(1200*1024,42);
  binary.put('image',{photo,expiresAt:Date.now()+60000});
  await binary.flush();
  const restored=await Dynamo.open(doc,table);
  assert.deepEqual(restored.get('image')?.photo,photo);
  restored.put('image',{photo:Buffer.from(photo),expiresAt:Date.now()-60000});
  await restored.flush();
  await doc.send(new DeleteCommand({TableName:table,Key:{pk:'voice#1',sk:'photo#image#1'}}));
  assert.equal((await Dynamo.open(doc,table)).get('image')?.photo,null);
  console.log('PASS paginated photo recovery and partially expired evidence');
} finally {
  await client.send(new DeleteTableCommand({TableName:table}));client.destroy();
}
