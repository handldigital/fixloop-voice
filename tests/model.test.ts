import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {openAI, Service} from '../src/service.js';
import {Store} from '../src/store.js';

test('model checks a synthetic quote once and cannot change amounts or approve the job', async t => {
  const store = new Store();
  t.after(() => store.close());
  const id = store.create();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url:string, req: RequestInit) => {
    calls++;
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(String(req.body));
    assert.equal(body.store,false);
    assert.equal(body.reasoning_effort,'none');
    assert.equal(body.model,'gpt-6-luna');
    assert.equal(body.messages[1].content,'The total is $280 including parts and labor.');
    return Response.json({choices:[{message:{content:'TOTAL'}}]});
  });
  const svc = new Service(store,openAI('fictional'));
  const first=await svc.speech(id,'1','The total is $280 including parts and labor.');
  assert.equal(first.state.status,'confirming');
  const second=await svc.speech(id,'2','Yes, I confirm $280.');
  assert.equal(calls,1);
  assert.equal(second.state.status,'pending');
  assert.equal(second.state.amountCents,28000);
});

test('a provider error or unexpected classification does not authorize a quote', async t=>{
  const mock = t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:429}));
  const classify=openAI('fictional');
  assert.equal(await classify('$280'),false);
  mock.mock.mockImplementation(async()=>Response.json({choices:[{message:{content:'TOTAL $380 approved'}}]}));
  assert.equal(await classify('$280'),false);
});
