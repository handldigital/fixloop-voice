import {randomBytes, randomUUID} from 'node:crypto';
import {browser} from '../src/http.js';
import {Service} from '../src/service.js';
import {Store} from '../src/store.js';
import {passwordHash} from '../src/owner.js';

const db=new Store(':memory:', 'owner');
const service=new Service(db);
async function practice(turns:string[],decision?:'approve'|'decline') {
  await new Promise(resolve=>setTimeout(resolve,5));
  const call=randomUUID();
  const id=db.create(call,true);
  db.connect(call,db.invite(call));
  for (const text of turns) await service.speech(id,randomUUID(),text);
  db.endCall(id);
  if (decision) {
    const {state}=db.read(id);
    service.decision(id,randomUUID(),state.version,decision,{name:'owner',amountCents:state.amountCents!});
  }
}
await practice(['The total is $360.','That is correct.'],'decline');
await practice(['My quote is $125.','Yes.'],'approve');
await practice(['Between 150 and 190 dollars.']);
await practice(['The quote is $215 including parts and labor.','Correct.']);
await practice(['The quote is $180.','Actually, make it $280 including parts and labor.','Yes, I confirm $280.']);
const password=randomBytes(18).toString('base64url');
const port=Number(process.env.PREVIEW_PORT || 4312);
browser(service,{username:'owner',hash:await passwordHash(password)}).listen(port,'127.0.0.1',()=>{
  console.log('Local practice queue only. Discarded when this process stops.');
  console.log('http://127.0.0.1:'+port+'/owner');
  console.log('Username owner\nPassword '+password);
});
