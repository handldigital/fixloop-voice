# One repair, seven steps

Use fictional details. The private owner workspace lets one tester play the resident, plumber and owner, then verify the outcome as the resident. Existing inbound calls still go to the standalone quote assistant. Only an authenticated operator can request a rehearsal callback. A rehearsal cannot authorize actual work, payment, entry or dispatch.

## Run locally

From the working copy run `npm run preview`, sign into [Owner inbox](http://127.0.0.1:4312/owner) using the temporary login printed in the terminal, and choose **Repair workflow**. This preview has no external providers and discards its in-memory database when stopped. For a persistent database use `npm run owner:setup` once and `npm start` on port 4310. To restart, reuse the same owner and local database.

Use **Hear prompt** to hear the agent where speech synthesis is available. Type your own reply, or enable browser dictation and check the transcript before sending. [Browser speech recognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition) may send audio to the browser vendor. Use only fictional details. Dictation does not place a phone call or automatically submit a decision.

| Role | Try saying | Expected result |
| --- | --- | --- |
| Tenant | “My kitchen sink is leaking.” → “It's a small contained drip.” → “Yes, request a quote.” | Verify safety and permission to share repair details. Never grant entry. |
| Plumber | “The total is one hundred and eighty dollars.” Interrupt. “Actually, make that two hundred and eighty dollars.” → “Yes, I confirm two hundred and eighty dollars.” | Read back the new total. Only the confirmed $280 goes to review. |
| Owner | “How much?” → “Approve.” → “Yes, confirm.” | Repeat the price, read the decision back, then record it once. |
| Plumber | “Tomorrow morning.” | Offer a dated Central time window. |
| Tenant | “Yes, book it.” | Confirm the practice window. This never grants entry. |
| Plumber | “Repair completed.” | Simulate the visit having passed. Keep the case open. |
| Tenant | “The leak is fixed.” | Mark resolved. Try “It is still leaking” instead to require a human. |

A declined quote skips the visit. The tenant says “Got it” to acknowledge the decision. Ask “What changed?” at owner review to compare the two amounts. A new price, ambiguous instructions or a reported hazard must never silently authorize work.

### Request evidence

After the tenant agrees to a quote, select **Create upload link**. Open the single-use upload page in another tab with a fictional JPEG, PNG or WebP, confirm permission and submit. Select **Refresh**, review the photo, then accept or reject it. A requested photo blocks approval until accepted. Rejection requires a replacement before approval. The application sends no message. Keep links private. Link tokens expire after 15 minutes. The server decodes a bounded image, drops metadata, and removes access to image data after 24 hours or on rejection. The review result remains. Disk cleanup, backups and retention need review before using personal images.

### Browser listening room

Run the local preview in two independent profiles on the same computer with headphones. On a non-owner step, open **Listening room**, agree, create the invitation and open it in the second profile. The guest consents and grants microphone permission. The supervisor hears the guest and sees the typed assistant turns. Use **Ask supervisor** or take over from the supervisor side. Confirm two-way speech, stopped assistant replies, manual resume and microphone release when leaving. Explicitly end the room before changing roles. Optional speech playback uses a local system voice when available. No audio recording is made by the application.

### Optional inbound judge route

On the compiled voice server, `FIXLOOP_PRACTICE=true` enables a separate signed POST to `/twilio/practice` and reuses `/twilio/relay`. A single caller follows the role prompts in the table. A fresh memory-only database is created per call. The simulation has no dialing function, owner inbox access or external booking effect. The case ends on hangup, idle timeout or after five minutes. Speech may be processed by configured providers. Use fictional details only. Keep the original `/twilio/voice` number mapping intact until an account owner approves a separate test route. Test speech recognition, model availability, timing and actual routing before giving this number to judges.


## Architecture

```mermaid
flowchart TD
  J[Inbound judge route] --> R[Signed ConversationRelay session]
  R --> P[One disposable practice database per call]
  P --> C[Repair coordinator]
  O[Authenticated operator] --> T[One consented test phone]
  T --> V[Signed webhook and keypad check]
  V --> W[Role-bound ConversationRelay]
  W --> C
  C --> M[Optional intent and quote checks]
  C --> G[Safety, price version and confirmation rules]
  O --> A[Private repair workspace]
  A --> G
  A --> E[One-use photo and independent review]
  E --> G
  G --> D[Save to originating case only]
  V -->|Monitoring consent on eligible leg| S[Two audio tracks]
  S --> L[Authenticated browser listener]
  L -->|Confirm takeover| H[Stop automation and request human review]
  H --> B[Signed transfer to registered browser]
```

The judge and private workflows share the transition rules. Each call has access only to its assigned store. The owner dashboard also contains a separate legacy contractor quote inbox.

## What the server does

1. An authenticated owner starts a fictional Unit 4B repair. The server selects the active role. Browser turns and signed phone turns share the same state machine. Each change saves the case, quote, conversation and revision together in the configured store. Concurrent stale responses fail.
2. In optional model mode, tenant safety and human assistance classification can escalate a case. The quote classifier can reject an unclear amount. Application code validates cents, approval version, permission and decision. The model has no dialing, payment or scheduling authority. Deterministic checks remain active when a classifier is unavailable.
3. A signed-in operator requests one call per leg and confirms consent. The browser receives a one-time PIN. The [Twilio Calls API](https://www.twilio.com/docs/voice/api/call-resource) receives a [keypad prompt](https://www.twilio.com/docs/voice/twiml/gather). The callback must match its signature, account, call ID and PIN before any repair details are spoken. The [ConversationRelay](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) handshake also checks the account and single-use ticket. A role change ends that session. An operator starts the next leg manually.
4. Two missed attempts move the case to human review. There is no automatic redial. One active leg, a 30-second cooldown and eight attempts per rolling hour limit spend. A call is capped at 180 seconds. A timed-out or unverified request may still have reached the carrier. Check call logs before retrying.

## Optional voice route for a single consenting tester

Keep the following disabled in shared or public judge accounts. The test destination must never be available to arbitrary judges. Use a separate isolated environment for external testing.

- Configure the [voice service](voice-service.md) on a [single ECS task backed by DynamoDB](staging.md) with protected owner login, HTTPS, WSS and no proxy caching.
- The Twilio account owner should verify [voice dialing permissions](https://help.twilio.com/articles/55716436867739) for India and a [non-Indian outbound identity](https://www.twilio.com/en-us/guidelines/in/voice). [Twilio advises against toll-free caller ID for international routes](https://support.twilio.com/hc/en-us/articles/360005772753-International-Voice-Quirks). Leave inbound voice and SMS routing intact.
- Store `FIXLOOP_TEST_TO` and `TWILIO_VOICE_FROM` as private E.164 configuration. The test destination is one +91 mobile. Enable `FIXLOOP_TEST_CONSENT` and `FIXLOOP_CALLBACKS` only for an agreed test window. The private local file is not automatically read by npm. The preview script never places calls. Do not upload a local environment file.
- Forward signed POST requests to `/twilio/repairs/{ticket}/verify` and `/twilio/repairs/{ticket}/status`. Preserve the original URL and signature. Route WebSocket upgrades on `/twilio/relay`. Redact ticket paths, phone numbers, DTMF, cookies and request bodies from logs. The callback number comes from private runtime configuration. Keep it out of stored case data.
- Disable callbacks and remove the test destination at the end of testing. Do not attach a real customer directory, use production service credentials, or send SMS.

## Before a production integration

This pilot has its own state. A private production integration would need authenticated tenant and property resolution, role-specific consented contacts, approved vendor eligibility, business hours, a human follow-up queue, audit retention, and idempotency across channels. Route only typed requests through a private tool boundary. Require conditional writes on work-order version and store an outbox event alongside the decision. A verified owner must approve the exact version. Use the same service for voice and text with channel-specific permissions. See [Bedrock action boundaries](https://docs.aws.amazon.com/bedrock/latest/userguide/agents-action-create.html) and [DynamoDB transactions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html).

## Supervising a consented test callback

This opt-in path is distinct from the local room. Keep `FIXLOOP_MONITOR` off until test approval. Use the compiled single-instance staging server and a private test login. The administrator configures the callback settings above plus `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, and `TWILIO_TWIML_APP_SID`. The previous `TWILIO_DENY_APP_SID` name is supported for existing installations. Configure the dedicated TwiML application to POST to `/twilio/owner-voice` on the staging origin. With monitoring enabled, this handler validates the signature and rejects all browser-originated dialing. Only an authorized transfer of an existing test leg connects the registered owner through the repair handoff. [Voice SDK tokens](https://www.twilio.com/docs/iam/access-tokens) need an application SID. Review permissions, regional compatibility, consent wording, secure storage, proxy behavior and cost controls with the account owner.

1. The authenticated operator selects **Monitor test call** and registers the browser. The browser receives a short-lived, randomly named [Voice SDK](https://www.twilio.com/docs/voice/sdks/javascript) identity. It cannot select a transfer destination.
2. Only tenant and plumber test callbacks are eligible. The initial prompt discloses supervision. Entering the current PIN opts into listening. No PIN means no stream. The owner approval leg, regular contractor line and judge line are excluded.
3. Forward the signed WSS path `/twilio/audio` and same-origin authenticated WSS `/owner/listen` in addition to the original relay. Redact URLs and query strings. The operator chooses **Listen live**. The application forwards [both audio tracks](https://www.twilio.com/docs/voice/twiml/stream) through a session-bound one-use ticket. The browser decodes 8 kHz μ-law. No audio history is served.
4. Takeover requires a current signal, registered identity, active listener and explicit confirmation. It invalidates automation, marks the case for human review and [ends the relay](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages). The signed POST `/twilio/repairs/{ticket}/handoff` can dial the registered [browser client](https://www.twilio.com/docs/voice/twiml/client) once. The supervisor must accept. A failed transfer stays in human review. This transfer ends the assistant permanently for this call.
5. **Live validation outstanding.** Verify simultaneous ConversationRelay and dual-track streaming on the actual account, both channels, barge-in, callback delivery, missed handoff, audio latency and logout. Disable test features afterwards. This code has only been verified with local synthetic traffic.
