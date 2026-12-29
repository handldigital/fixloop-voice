#!/bin/sh
set -eu
image=${1:-fixloop-voice:staging}
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64
container=''
cleanup() {
  if [ -n "$container" ]; then
    docker stop -t 3 "$container" >/dev/null
    container=''
  fi
}
trap cleanup EXIT
for scenario in disabled synthetic; do
  set --
  if [ "$scenario" = synthetic ]; then
    # Generate throwaway credentials for the isolated signature checks.
    sid="AC$(node -p 'require("node:crypto").randomBytes(16).toString("hex")')"
    token=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
    set -- -e PUBLIC_BASE_URL=https://example.invalid -e TWILIO_ACCOUNT_SID="$sid" -e TWILIO_AUTH_TOKEN="$token" -e VOICE_AI=deterministic
  fi
  container=$(docker run -d --rm --read-only --network none --platform linux/amd64 "$@" "$image")
  docker exec -i "$container" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {once} from 'node:events';
import twilio from 'twilio';
import {WebSocket} from 'ws';
const base='http://127.0.0.1:8080';
const active=Boolean(process.env.TWILIO_ACCOUNT_SID);
const check=async (path,expected,options)=>assert.equal((await fetch(base+path,options)).status,expected,path);
for (let i=0;i<40;i++){
  try {await check('/health',200); break;} catch(e){if(i===39) throw e;await wait(200);}
}
assert.notEqual(process.getuid(),0);
for (const name of ['.env','src','dist/server.js','tests','.git']) assert.ok(!existsSync(name));
await check('/ready',active?200:503);
for(const path of ['/','/owner','/owner/app.js','/api/owner/calls','/api/session','/.env','/api/session?live=1']) await check(path,404);
const form={AccountSid:process.env.TWILIO_ACCOUNT_SID || 'test', CallSid:'CA'+'b'.repeat(32)};
const post=(signature)=>fetch(base+'/twilio/voice',{method:'POST',body:new URLSearchParams(form),headers:{'x-twilio-signature':signature}});
assert.equal((await post('bad')).status,active?403:503);
const wsurl='ws://127.0.0.1:8080/twilio/relay';
const rejected=new WebSocket(wsurl);
const [error]=await once(rejected,'error');
assert.match(error.message,active?/403/:/503/);
if (active) {
  const token=process.env.TWILIO_AUTH_TOKEN;
  const signature=twilio.getExpectedTwilioSignature(token,'https://example.invalid/twilio/voice',form);
  const xml=await (await post(signature)).text();
  const ticket=xml.match(/name="ticket" value="([^"]+)"/)?.[1];
  assert.ok(ticket);
  const sig=twilio.getExpectedTwilioSignature(token,'wss://example.invalid/twilio/relay',{});
  const ws=new WebSocket(wsurl,{headers:{'x-twilio-signature':sig}});
  const timeout=setTimeout(()=>ws.terminate(),5000);
  await once(ws,'open');
  const transmit=message=>ws.send(JSON.stringify(message));
  transmit({type:'setup',accountSid:form.AccountSid,callSid:form.CallSid,customParameters:{ticket}});
  for(const [voicePrompt,match] of [['$180',/180/],['Actually, make that $280',/280/],['yes',/review \$280/]]) {
    transmit({type:'prompt',last:true,voicePrompt});
    const [reply]=await once(ws,'message');
    assert.match(JSON.parse(reply.toString()).token,match);
  }
  ws.close();
  clearTimeout(timeout);
}
console.log('PASS',active?'signed synthetic Twilio exchange':'disabled voice routes','| non-root | no network | read-only | isolated UI');
JS
  cleanup
done
