# Voice service operator guide

[Back to FixLoop Voice](../README.md)

## Choose a mode

The [local entry point](../src/server.ts) serves a private walkthrough on loopback. It can also start a separate voice listener that shares the walkthrough's database. The [container entry point](../src/staging.ts) exposes signed voice and health routes. The optional authenticated owner console uses that same process and store. The unauthenticated typed walkthrough and the peer listening room are loopback only. The private repair workspace has separate [voice practice, supervision and consent settings](repair-rehearsal.md).

### Start the private walkthrough

Run `npm ci` and `npm start`. Visit [the local console](http://127.0.0.1:4310/). This path uses typed messages and rules alone by default. Set `DATABASE_PATH=:memory:` to discard the sessions on exit. Never forward the console port to the internet.

### One-person judge rehearsal

Run `npm run preview:judge` with dependencies installed. Open the printed local address ending in `/judge`. The terminal simulates the plumber's speech and the browser simulates the owner. Wait for the readback before typing each answer.

1. Type `The total is $180`. Type `/interrupt` followed by `Actually, $280 not $180`.
2. After the corrected readback, type `Exactly`. To check interruption handling, interrupt that readback first and type `Yes`. The assistant should ask again. Wait for the new readback before confirming.
3. Enter the eight digits shown in the terminal. Check that $180 is crossed out and only $280 is actionable. Try going back before confirming the choice.
4. Confirm an approval or decline and check the same terminal for the decision and $280. Use `/exit` to stop. Restart the simulator for another session.

The CLI uses random local signing material, an ephemeral loopback port and memory-only stores. It has no dialer or model provider. The terminal displays the simulated assistant's speech including its temporary code. Keep that code out of logs and recordings.

The opt-in service route `POST /twilio/judge` uses the usual signed `/twilio/relay` socket with a separate one-use ticket. Enable only for fictional rehearsals. It shares the inbound limits. On a single process, serve `/judge`, `/judge.css`, `/judge.js`, `/judge-logo.svg` and the three JSON POST endpoints `/api/judge/pair`, `/api/judge/status` and `/api/judge/decision` from the configured HTTPS origin. Preserve Host and Origin and disable proxy caching. A random browser token stays in page memory. Pairing is limited to eight failed guesses per client per minute. A paired review retains the original two-minute expiry. New speech, interruption, disconnect or a decision revokes it. The page checks authenticated review status every 1.5 seconds and asks for a new code on loss of access. The server rejects stale decisions immediately. The judge session ends after five minutes even if new codes have been issued. After a correction, confirm the new total and enter the new code. For a lost code, request a repeat while connected. If the session has ended, start a new rehearsal.

Judge mode requires `TRUSTED_PROXY_IPS`. Use exact IP addresses for the immediate reverse proxies. Each proxy must overwrite `X-Forwarded-For` or append its actual client address on the right. The server ignores the header from any other peer. Verify that different clients reach the server as different IPs before judging. The loopback simulator configures its own local peer.

After pairing, try saying “thank you” or “could you repeat the code?” The old page loses access as soon as speech starts. Only a recognized acknowledgement or support question keeps the confirmed price and gives a new code. If a harmless fragment has no final text for 2.2 seconds, the assistant explains the gap and issues a replacement code. Unknown final or partial speech suspends review until the caller confirms the amount again. Explicit price or scope uncertainty requires a complete new total and readback. No partial speech confirms a price.

The shared interpreter handles each stage before considering a suggested action. An assisted step asks its own question, valid only on the next uninterrupted turn in the same case and role. A quoted price requires a complete spoken total parsed in code. The owner then chooses and confirms separately. Invalid model answers fall back to the local interpreter.

Both the ticket and the review require the process holding the live relay. A restart discards this simulation. Never use the spoken code to grant owner access or to issue real work, entry, dispatch or payment.

### Model proposals

With `VOICE_AI=openai`, [the proposal adapter](../src/proposals.ts) requests a phase-specific action, verbatim evidence, optional verbatim price text and an uncertainty flag using a [strict response schema](https://developers.openai.com/api/docs/guides/structured-outputs). The provider receives the current text, role and phase with the classification instructions. It has no tools or write access. New prices require agreement between an exact source span and the complete local money parse. Contractors must hear and confirm the current price. A confirmation can never be inferred from model output. If the provider gives no answer, the deterministic rules handle the entire reply, including a plain new price. A correction with no earlier amount needs a standalone total. Malformed or conflicting proposals cannot establish a price. Hazard and handoff rules take priority.

A supported proposal can ask for a single step when the ordinary parser would ask again. The caller must confirm it in a new, uninterrupted turn. The four operational steps are permission to share repair details for a quote, selecting an offered window, accepting a booking and reporting work complete. The server checks the whole reply for evidence in the right role, refusals, conditions, questions, conflicting times and costs. A work report still requires independent tenant verification.

A vague description of a drip gets one safety follow-up. A danger signal stops the workflow. At verification, “No, leaking” keeps the case open for human follow-up, while “no leaking” prompts a specific yes/no question. Only the next uninterrupted answer can respond to that question.

Use `node --import tsx scripts/check-language.ts` for the synthetic phrase table and `node --import tsx scripts/check-safety.ts` for seeded safety scenarios. Run `node --import tsx scripts/check-fresh.ts --final` to compare the rules with an ideal simulated proposal on 120 single-turn replies. The automated provider tests use stubs. Actual model quality and telephone speech recognition need separate validation.

### Optional live call in a controlled test environment

1. Follow [Twilio's ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding). Have the account administrator approve the AI settings and set up an inbound Voice number. Leave all SMS settings unchanged.
2. Configure the public HTTPS origin and the settings below. Keep secret values in a private file or secret manager. Use only fictional repair details on calls.
3. For the local entry point, use an approved TLS proxy that forwards only the voice listener to loopback port 4311. Start with `node --env-file=.env --import tsx src/server.ts`. The container instead receives runtime settings and listens on port 8080 by default.
4. Set the inbound Voice webhook to **POST** at `https://<host>/twilio/voice`. The returned TwiML selects `wss://<host>/twilio/relay`. Use the exact configured host, preserve the Twilio signature header and pass the WebSocket upgrade. Avoid redirects and path rewrites.
5. On a test call, give a price, interrupt with a different total and confirm it after the new readback. Sign in at /owner and select the matching call. No login is granted through an inbound call. A voice-only process with no owner configured cannot deliver an owner decision.

### Owner setup

Use `npm run owner:setup` in a private terminal to generate a random password and a salted scrypt verifier in `.data/owner.json`. The command refuses to replace an existing credential file. Use a separate credential for each environment. For a hosted test, generate a dedicated login in an isolated working directory. Put the username in OWNER_USERNAME and the complete hash field in OWNER_PASSWORD_HASH through the secret manager. Never copy the local credential file into a container. Rotate using a new verifier with the same username and restart. A different username does not inherit prior calls.

Follow the [ECS storage and release guide](staging.md) for DynamoDB. When running the compiled server outside ECS with SQLite and an owner inbox, set `DATABASE_PATH` to a persistent absolute path on a writable local volume. Use one writer and one process.

Forward /owner, /owner/* and /api/owner/* through the same HTTPS host as the voice routes. Preserve Host, Origin and cookies. Disable response caching. The deployment defaults to hiding these routes without credentials. Protect the sign-in route with edge rate limits. Owner session cookies expire on process restart or sign-out, after 30 minutes without a write, or at eight hours. The browser must resubmit a fresh decision after a quote changes. No automatic billing, payments or dispatch.

`npm run check:staging` runs the compiled service on isolated loopback ports and exercises signed messages, authentication, stale and duplicate approval protection, and recovery after process restarts. It does not start Docker or call external providers.

### Routes

| Method | Path | Expected result |
| --- | --- | --- |
| GET or HEAD | `/health` | 200 when the voice listener is up. Use for load balancer liveness. |
| GET or HEAD | `/ready` | 200 with voice configuration, 503 while disabled. This check does not contact providers. |
| POST | `/twilio/voice` | A valid signed form returns TwiML. An invalid signature returns 403 when configured. |
| WSS | `/twilio/relay` | Signed WebSocket upgrade followed by a matching session ticket. Interim speech cannot confirm anything and revokes a paired judge review. |

The container returns 503 on the voice paths before configuration. In the local entry point the optional voice listener stays off until configured. A passing health check alone cannot verify a live call.

## Relay and sign-in limits

The signed quote, judge and practice routes share a rolling budget of 20 new call IDs per minute and 8 active inbound relays. A retry of an admitted call ID does not spend a second slot in the same window. Setup also checks capacity, so an earlier ticket cannot bypass a full listener. Callbacks retain their separate consent checks and limits. These controls are local to one running process. Keep edge limits in place and use shared admission state before scaling out.

An owner login allows eight failed attempts per client in a one-minute window. The default client is the socket peer. Configure TRUSTED_PROXY_IPS only for a known direct proxy that appends the actual peer IP to X-Forwarded-For or replaces that header. Only its rightmost address is used. Clients behind an unconfigured proxy or a shared NAT can share a limit. Use an edge policy if the proxy addresses are dynamic. Password checks run one at a time, with a bounded queue.

The [ConversationRelay settings](https://www.twilio.com/docs/voice/twiml/connect/conversationrelay) use US English, Amazon Joanna-Neural and repair vocabulary hints. Short replies remain audible to the assistant with ignoreBackchannel set to false. The [interrupt event](https://www.twilio.com/docs/voice/conversationrelay/websocket-messages) describes interrupted playback. No partial utterance counts as confirmation. Check pronunciation and echo filtering on a separately authorized live call before rollout.

The voice_turn metric records the route, outcome and milliseconds from a final prompt to application dispatch or discard. It excludes transcription, audio playback and carrier time. Classifier warnings include only a fixed task, failure category and optional HTTP status. Never attach request bodies or call identifiers to these metrics.

## Configuration

| Name | Where to set it | Purpose |
| --- | --- | --- |
| `OWNER_USERNAME`, `OWNER_PASSWORD_HASH` | Account and secret | Provide a username and a salted verifier. The compiled staging service also accepts a private `OWNER_PASSWORD` injected at runtime instead of the verifier. It hashes the password once at startup and rejects conflicting sources. |
| `TRUSTED_PROXY_IPS` | Required when `FIXLOOP_JUDGE=true` | Comma-separated exact IPs of trusted immediate proxies. Judge mode refuses to start with an empty or invalid list. |
| `OWNER_AI_SUMMARY` | Optional | With openai mode, set true to classify stated inclusions in the final price utterance after confirmation. Unsupported output falls back to the history. |
| `PORT` | Runtime configuration | Container listener, default 8080. In the local entry point this sets the private UI port, default 4310. |
| `VOICE_PORT` | Local configuration only | Local voice listener, default 4311. |
| `PUBLIC_BASE_URL` | Runtime configuration | Public HTTPS origin, without a path or query. Required for voice. |
| `FIXLOOP_JUDGE` | Runtime configuration | Set to `true` only for the isolated one-person judge route. Disabled by default. |
| `VOICE_AI` | Runtime configuration | Choose `deterministic` or `openai` for calls. Unset disables the relay. |
| `TWILIO_ACCOUNT_SID` | Private runtime configuration | Expected Twilio account for incoming signed events. |
| `TWILIO_AUTH_TOKEN` | Secret store | Validates webhook and WebSocket signatures. |
| `OPENAI_API_KEY` | Secret store | Project key for optional model-assisted checks. Required only for `openai`. |
| `OPENAI_MODEL` | Runtime configuration | Omitting the model or supplying a blank value selects the shared gpt-6-luna default for model-assisted checks. |
| `DYNAMODB_TABLE` | Required on ECS | Existing staging table with string keys `pk` and `sk`. Use the task role. |
| `DATABASE_PATH` | Outside ECS only | SQLite file. Omit when using DynamoDB. |

For a local provider check, create a private `.env` using the names in [the example](../.env.example). On macOS or Linux use `chmod 600 .env`. A dedicated project key with Chat Completions request permission is sufficient for this check. Only after approving the external request, run `node --import tsx scripts/check-quote.ts --live`. It sends one fictional quote for classification. The second turn confirms the amount locally. The automated test suite never runs this command.

## Linux container verification

Run these commands from the repository root with Docker and Node installed.

```sh
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load -t fixloop-voice:staging .
sh scripts/test-container.sh
```

The script starts two short-lived containers with no external network, a read-only filesystem and a non-root user. It checks disabled routes first, then uses throwaway credentials for a signed webhook and WebSocket exchange. It checks that the owner routes remain closed without credentials and that no simulation API or private environment file is public.

## Deployment boundary

The [checks workflow](../.github/workflows/checks.yml) has read-only repository access. It does not deploy, retrieve secrets or require a cloud account.

For AWS staging, an operator can publish an image using a scoped SSO role. Configure the task with ordinary runtime variables and [ECS secret references](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data.html). Grant the task execution role access to the specific secrets it needs. Start fresh tasks after rotating injected secrets. Never put a key in the image, repository, README or workflow logs.

If deployment is automated later, restrict a separate role to the approved repository and protected staging environment using [GitHub OIDC for AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws). Restrict that environment to reviewed branches. Keep pull request checks independent of deployment.

Use a single task. Durable quotes and decisions survive restarts in DynamoDB. Active sockets, browser sessions and pairing codes are process-local. Drain the service before replacing a task.
