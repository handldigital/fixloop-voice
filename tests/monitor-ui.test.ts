import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Browser fixture deliberately has no real network, media devices or SDK.
const script = readFileSync(new URL('../public/monitor.js', import.meta.url), 'utf8');
class Element {
  hidden = false; disabled = false; textContent = '';
  children: Element[] = [];
  focus() {}
  onclick: () => unknown = () => {};
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
}
class Incoming extends EventEmitter {
  accepted = false; rejected = false; muted = false;
  customParameters = new Map<string,string>();
  constructor(id:string){ super(); this.customParameters.set('monitorId', id); }
  reject(){ this.rejected = true; this.emit('reject'); }
  accept(){ this.accepted = true; this.emit('accept'); }
  disconnect(){ this.emit('disconnect'); }
  mute(state:boolean){ this.muted = state; }
  isMuted(){ return this.muted; }
}
const tick = () => new Promise(resolve => setImmediate(resolve));

async function setup() {
  const elements = new Map<string,Element>();
  const el = (id:string) => {
    if (!elements.has(id)) elements.set(id,new Element());
    return elements.get(id)!;
  };
  const actions:string[] = [];
  const frames:Float32Array[] = [];
  const sdk = new EventEmitter();
  let ws:Socket;
  class Socket {
    onmessage?: (input:{data:string})=>void;
    constructor(url:URL){
      assert.equal(url.href,'wss://local.invalid/owner/listen?ticket=once');
      ws = this;
    }
    close(){}
    audio(track:string) {
      this.onmessage?.({data: JSON.stringify({track, payload:Buffer.from([0xff,0x80,0]).toString('base64')})});
    }
  }
  const window = {
    addEventListener:()=>{},
    Twilio: {Device:class {
      on = sdk.on.bind(sdk);
      register(){ sdk.emit('registered'); }
      destroy(){}
    }}
  };
  runInNewContext(script, {
    window, document:{getElementById:el,createElement:()=> new Element()},
    AbortSignal, clearTimeout:()=>{}, setTimeout:()=>0, URL, atob,
    location:{origin:'https://local.invalid',protocol:'https:'},
    WebSocket: Socket,
    AudioContext:class {
      state='running'; currentTime=1;
      resume(){}
      async close(){}
      createBuffer(_:number,size:number,rate:number) {
        assert.equal(rate,8000);
        const data = new Float32Array(size);
        frames.push(data);
        return {duration:size/rate,getChannelData:()=>data};
      }
      createBufferSource(){ return {connect:()=>{}, start:()=>{}}; }
    },
    fetch: async (url:string, options:{body?:string;headers?:Record<string,string>}) => {
      const reply = (body:unknown)=>({ok:true,json:async()=>body});
      if(url==='/api/owner/session')return reply({csrf:'local'});
      assert.equal(url,'/api/owner/monitor');
      if(!options.body) return reply({enabled:true,calls:[{id:'case',speakingAs:'Tenant',phase:'available'}]});
      assert.equal(options.headers?.['X-CSRF-Token'],'local');
      const {action,id,identity}=JSON.parse(options.body);
      actions.push(action);
      if(action==='register')return reply({identity:'operator',token:'dummy'});
      assert.equal(id,'case');
      if(action==='listen')return reply({ticket:'once'});
      assert.equal(action,'takeover');
      assert.equal(identity,'operator');
      return reply({ok:true});
    }
  });
  await tick();
  const ring = (id:string) => {
    const call = new Incoming(id);
    sdk.emit('incoming',call);
    return call;
  };
  return {el, actions, frames, ring, play:(track:string)=>ws.audio(track)};
}

test('monitor waits for clicks, decodes both audio tracks and only accepts a matching requested transfer', async () => {
  const {el,actions,frames,ring,play}=await setup();
  assert.equal(actions.length,0);
  await el('register').onclick();
  assert.equal(ring('case').rejected,true);
  await el('calls').children[0]!.children[1]!.onclick();
  assert.equal(el('transfer').hidden,true);
  play('unexpected');
  play('inbound');
  play('outbound');
  assert.equal(frames.length,2);
  assert.equal(frames[0]![0],0);
  assert.ok(frames[1]![1]! > 0.48 && frames[1]![2]! < -0.48);
  assert.equal(el('transfer').hidden,false);
  el('transfer').onclick();
  assert.deepEqual(actions,['register','listen']);
  await el('request').onclick();
  assert.deepEqual(actions,['register','listen','takeover']);
  assert.equal(ring('other').rejected,true);
  const call = ring('case');
  assert.equal(call.accepted,false);
  assert.equal(el('ring').hidden,false);
  assert.equal(ring('case').rejected,true);
  el('accept').onclick();
  assert.equal(call.accepted,true);
  el('mute').onclick();
  assert.equal(call.muted,true);
  el('hangup').onclick();
  assert.equal(el('hangup').hidden,true);
});

test('cancel and stop listening leave the assistant active without requesting a transfer', async () => {
  const {el,actions,play}=await setup();
  await el('register').onclick();
  await el('calls').children[0]!.children[1]!.onclick();
  play('inbound');
  el('transfer').onclick();
  el('cancel').onclick();
  await el('request').onclick();
  el('stop').onclick();
  assert.deepEqual(actions,['register','listen']);
  assert.equal(el('transfer').hidden,true);
});
