import { probe } from './probe.js';
import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import twilio from 'twilio';
import { Fault, greeting } from './domain.js';
import { body, fail } from './http.js';
import type { Service } from './service.js';

interface Config { origin: string; token: string; account: string }
export function voice(service: Service, config: Config) {
  const base = new URL(config.origin);
  if (base.protocol !== 'https:' || base.href !== base.origin + '/' || !config.token || !config.account)
    throw new Error('Use a public HTTPS origin and Twilio credentials.');
  const relay = base.origin.replace('https:', 'wss:') + '/twilio/relay';
  function valid(req: IncomingMessage, url: string, form: Record<string,string> = {}) {
    const sig = req.headers['x-twilio-signature'];
    return typeof sig === 'string' && twilio.validateRequest(config.token,sig,url,form);
  }
  const server = createServer(async (req,res) => {
    if (probe(req, res, true)) return;
    try {
      if (req.method !== 'POST' || req.url !== '/twilio/voice') throw new Fault('Not found.',404);
      if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded')
        throw new Fault('Expected form.',415);
      const params = new URLSearchParams(await body(req));
      const form = Object.fromEntries(params);
      if (params.size !== Object.keys(form).length || !valid(req,base.origin + req.url,form) ||
          form.AccountSid !== config.account || !/^CA[a-f0-9]{32}$/i.test(form.CallSid || ''))
        throw new Fault('Invalid webhook.',403);
      const ticket = service.store.invite(form.CallSid!);
      const xml = new twilio.twiml.VoiceResponse();
      xml.connect().conversationRelay({url:relay, welcomeGreeting:greeting, interruptible:'speech'})
        .parameter({name:'ticket',value:ticket});
      res.writeHead(200,{'Content-Type':'text/xml'}).end(xml.toString());
    } catch (error) { fail(res,error); }
  });
  const wss = new WebSocketServer({noServer:true, maxPayload:16384});
  const active = new Set<string>();
  server.on('upgrade',(req,socket,head) => {
    if (req.url !== '/twilio/relay' ||
        !(valid(req,relay) || valid(req,base.origin + req.url))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req,socket,head,ws => {
      let id: string | undefined;
      let epoch = 0;
      let queued = 0;
      let queue = Promise.resolve();
      const timeout = setTimeout(() => ws.close(1008),5000);
      const close = () => {
        clearTimeout(timeout);
        if (id) active.delete(id);
        epoch++;
      };
      ws.on('close',close);
      ws.on('error',() => ws.terminate());
      ws.on('message',(raw,binary) => {
        try {
          if (binary) throw new Error();
          const m = JSON.parse(raw.toString());
          if (!id) {
            if (m.type !== 'setup' || m.accountSid !== config.account ||
                typeof m.callSid !== 'string' || typeof m.customParameters?.ticket !== 'string')
              throw new Error();
            const session = service.store.connect(m.callSid,m.customParameters.ticket);
            if (active.has(session)) throw new Error();
            id = session;
            active.add(id);
            clearTimeout(timeout);
            return;
          }
          if (m.type === 'setup' || m.type === 'error') throw new Error();
          if (m.type === 'interrupt') {
            epoch++;
            service.interrupt(id);
            return;
          }
          if (m.type !== 'prompt' || m.last !== true) return;
          if (typeof m.voicePrompt !== 'string' || !m.voicePrompt.trim() || m.voicePrompt.length > 500 || ++queued > 8)
            throw new Error();
          const current = epoch;
          const session = id;
          queue = queue.then(async () => {
            const stale = () => epoch !== current || ws.readyState !== WebSocket.OPEN;
            if (stale()) return;
            const result = await service.speech(session,randomUUID(),m.voicePrompt,stale);
            if (!stale()) ws.send(JSON.stringify({type:'text',token:result.state.events.at(-1)!.text,last:true}));
          }).catch(() => ws.close(1008)).finally(() => { queued--; });
        } catch { ws.close(1008); }
      });
    });
  });
  return server;
}
