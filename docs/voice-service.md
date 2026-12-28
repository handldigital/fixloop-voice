# Voice service operator guide

[Back to FixLoop Voice](../README.md)

## Choose a mode

The [local entry point](../src/server.ts) serves a private walkthrough on loopback. It can also start a separate voice listener that shares the walkthrough's database. The [container entry point](../src/staging.ts) starts only the voice listener. An owner on another machine cannot use the local console to review a container call.

### Start the private walkthrough

Run `npm ci` and `npm start`. Visit [the local console](http://127.0.0.1:4310/). This path uses typed messages and rules alone by default. Set `DATABASE_PATH=:memory:` to discard the sessions on exit. Never forward the console port to the internet.

### Optional live call in a controlled test environment

1. Follow [Twilio's ConversationRelay onboarding](https://www.twilio.com/docs/voice/conversationrelay/onboarding). Have the account administrator approve the AI settings and set up an inbound Voice number. Leave all SMS settings unchanged.
2. Configure the public HTTPS origin and the settings below. Keep secret values in a private file or secret manager. Use only fictional repair details on calls.
3. For the local entry point, use an approved TLS proxy that forwards only the voice listener to loopback port 4311. Start with `node --env-file=.env --import tsx src/server.ts`. The container instead receives runtime settings and listens on port 8080 by default.
4. Set the inbound Voice webhook to **POST** at `https://<host>/twilio/voice`. The returned TwiML selects `wss://<host>/twilio/relay`. Use the exact configured host, preserve the Twilio signature header and pass the WebSocket upgrade. Avoid redirects and path rewrites.
5. On a test call, give a price, interrupt with a different total and confirm it after the new readback. For the local entry point, open [the latest call](http://127.0.0.1:4310/?live=1) to review the quote. The container stops at a pending review.

### Routes

| Method | Path | Expected result |
| --- | --- | --- |
| GET or HEAD | `/health` | 200 when the voice listener is up. Use for load balancer liveness. |
| GET or HEAD | `/ready` | 200 with voice configuration, 503 while disabled. This check does not contact providers. |
| POST | `/twilio/voice` | A valid signed form returns TwiML. An invalid signature returns 403 when configured. |
| WSS | `/twilio/relay` | Signed WebSocket upgrade followed by a matching session ticket. Interim speech is ignored. |

The container returns 503 on the voice paths before configuration. In the local entry point the optional voice listener stays off until configured. A passing health check alone cannot verify a live call.

## Configuration

| Name | Where to set it | Purpose |
| --- | --- | --- |
| `PORT` | Runtime configuration | Container listener, default 8080. In the local entry point this sets the private UI port, default 4310. |
| `VOICE_PORT` | Local configuration only | Local voice listener, default 4311. |
| `PUBLIC_BASE_URL` | Runtime configuration | Public HTTPS origin, without a path or query. Required for voice. |
| `VOICE_AI` | Runtime configuration | Choose `deterministic` or `openai` for calls. Unset disables the relay. |
| `TWILIO_ACCOUNT_SID` | Private runtime configuration | Expected Twilio account for incoming signed events. |
| `TWILIO_AUTH_TOKEN` | Secret store | Validates webhook and WebSocket signatures. |
| `OPENAI_API_KEY` | Secret store | Project key for optional model-assisted checks. Required only for `openai`. |
| `OPENAI_MODEL` | Runtime configuration | Optional text classifier model. See [the classifier](../src/service.ts) for its default. |
| `DATABASE_PATH` | Runtime configuration | SQLite path. Container defaults to memory. Local defaults to `.data/fixloop.sqlite`. |

For a local provider check, create a private `.env` using the names in [the example](../.env.example). On macOS or Linux use `chmod 600 .env`. A dedicated project key with Chat Completions request permission is sufficient for this check. Only after approving the external request, run `node --import tsx scripts/check-quote.ts --live`. It sends one fictional quote for classification. The second turn confirms the amount locally. The automated test suite never runs this command.

## Linux container verification

Run these commands from the repository root with Docker and Node installed.

```sh
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --load -t fixloop-voice:staging .
sh scripts/test-container.sh
```

The script starts two short-lived containers with no external network, a read-only filesystem and a non-root user. It checks disabled routes first, then uses throwaway credentials for a signed webhook and WebSocket exchange. It verifies that the operator UI, session API and private environment file are absent from the public interface.

## Deployment boundary

The [checks workflow](../.github/workflows/checks.yml) has read-only repository access. It does not deploy, retrieve secrets or require a cloud account.

For AWS staging, an operator can publish an image using a scoped SSO role. Configure the task with ordinary runtime variables and [ECS secret references](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data.html). Grant the task execution role access to the specific secrets it needs. Start fresh tasks after rotating injected secrets. Never put a key in the image, repository, README or workflow logs.

If deployment is automated later, restrict a separate role to the approved repository and protected staging environment using [GitHub OIDC for AWS](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws). Restrict that environment to reviewed branches. Keep pull request checks independent of deployment.

Use one task for the current demonstration. A process restart clears in-memory history, and independent replicas cannot share the webhook ticket or quote state. A production deployment needs shared durable storage, authenticated owner and caller access, consent, retention limits, rate controls and monitoring.
