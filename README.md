# FixLoop Voice

**A contractor changes a repair quote mid-call. Which amount reaches the property owner?**

FixLoop Voice reads the new total back to the contractor, waits for confirmation and lets the owner review the latest confirmed version. If the contractor revises it again, the old approval request expires.

[Try it locally](#try-it-locally) · [How it works](#how-it-works) · [Voice setup](docs/voice-service.md) · [MIT license](LICENSE)

## Try the one-person judge rehearsal

With dependencies installed, run `npm run preview:judge` and open the loopback URL it prints. Type the plumber's replies in the terminal. Use `$180`, then `/interrupt`, `Actually, make that $280` and `Exactly`, waiting for each readback. Enter the eight-digit code on the page. Review the corrected price and confirm approval or decline. The terminal prints the result on the same simulated connection. Use `/exit` to stop.

The [judge guide](docs/voice-service.md#one-person-judge-rehearsal) explains code replacement, expiry and the required trusted proxy configuration for judge mode. The simulator uses fictional details, in-memory storage and local WebSocket messages. No telephone, account or API key is needed.

## One repair, seven steps

Run `npm run preview`, sign in with the temporary login printed in Terminal and select **Repair workflow → New repair**. [Follow the script](docs/repair-rehearsal.md) from a tenant reporting a leak through a corrected quote, owner approval, a visit window, a work report and tenant verification. A tenant who still sees a leak can stop closure.

The local listening room lets a second browser join with consent, listen and take over. The [separate phone integration](docs/repair-rehearsal.md#supervising-a-consented-test-callback) is disabled by default and needs a live staging verification. All work orders, vendors, permissions and visits are fictional.

## One repair, two prices

A contractor calls about a kitchen sink leak. The owner needs the total for parts and labor before work can start. A transcript can contain both the old price and its correction. FixLoop Voice keeps a history of both while making only one version eligible for approval.

| Contractor says | What happens | Owner can decide? |
| --- | --- | --- |
| “The quote is $180.” | The agent reads back $180. | No |
| “Actually, make that $280.” | The new total replaces $180 and requires a fresh confirmation. | No |
| “Yes, I confirm $280.” | The current quote moves to owner review. | Yes, for $280 only |
| “Wait, I need to change that.” | An unresolved correction pauses the review. | No |

Approval records a decision. It does not send an SMS, authorize payment or dispatch a technician.

## Try it locally

Use Node.js 24 and npm. The browser walkthrough needs no account, microphone, phone number or API key. Run these commands in a terminal with no provider settings.

```sh
git clone https://github.com/handldigital/fixloop-voice.git
cd fixloop-voice
npm ci
npm start
```

Open [the repair review](http://127.0.0.1:4310/). Choose **Quote $180**, **Correct to $280**, then **Confirm $280**. Open the owner review, check the amount and approve or decline. Reset to try another conversation.

To test a stale approval, confirm $180 and then type “Actually, make that $280” before deciding. The owner must wait for the new confirmation. Try “between $180 and $280” to see the agent ask for one firm total.

For ECS, follow the [staging release and recovery guide](docs/staging.md).

The walkthrough uses one fictional work order created in memory for each new session. The default local database persists the session in an ignored file under `.data/`. Use `DATABASE_PATH=:memory: npm start` for disposable sessions on macOS or Linux. Reset starts a new session and leaves previous records in the configured store.

### Try the private owner inbox

Run `npm run preview`. Open [the disposable inbox](http://127.0.0.1:4312/owner) and use the temporary login shown in that terminal. The preview uses five fictional calls, stays on loopback and discards decisions on exit. Try reviewing $280, declining a second request, filtering decisions and signing out.

For a separate persistent local inbox, run `npm run owner:setup` once in a private terminal, save the generated password and start `npm start`. The [owner console](http://127.0.0.1:4310/owner) only shows calls received by the configured voice listener. The walkthrough never fills this inbox.

## How it works

```mermaid
flowchart TD
  A[Contractor call] --> B[Twilio ConversationRelay]
  B -->|Signed WebSocket| C[Voice service]
  D[Local browser walkthrough] --> E[Quote service]
  C --> E
  E --> F[Parse one USD amount]
  F --> G{Firm total?}
  G -->|Unclear| H[Ask for clarification]
  G -->|Yes| I[Read back the amount]
  I -->|Correction| F
  I -->|Confirmed| J[(Versioned quote and history)]
  J --> K[Authenticated owner inbox]
  K -->|Check version again| L[Approve or decline]
```

- **Voice.** A signed inbound webhook returns TwiML. ConversationRelay handles speech recognition and playback. The service processes final prompts and cancels outdated responses when callers interrupt.
- **Quote validation.** The parser extracts the price in integer cents. An optional model proposes an action with supporting words from the current reply. The service checks the role, wording, price and current version before moving forward. The model cannot set the price, confirm it or approve a repair. If the provider is unavailable, local rules handle clear replies and ask again when the meaning is uncertain. A malformed model response cannot establish a price.
- **Decision integrity.** The service checks the quote version in a transaction using SQLite locally or DynamoDB on ECS. Retrying a request with the same ID and payload cannot apply the same change twice.
- **Review.** The inbox shows individual call histories, quote revisions and amount-specific decisions. Owner access is opt-in and requires credentials. An optional AI extraction step identifies inclusions explicitly mentioned in the final quote. The application always calculates prices and tracks the decision itself.

## What runs where

| Mode | What you can verify |
| --- | --- |
| Local browser | Type both sides of the contractor and owner exercise. The owner decision is simulated on the same device. |
| Local service with a voice connection | Forward the signed voice routes through an approved HTTPS and WebSocket proxy. Sign in to review individual calls on the same machine. |
| Linux container | Signed inbound voice and health probes, with an optional owner inbox backed by a mounted database. The walkthrough is excluded. |

This is a single-work-order project for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/), Track 1. The voice interaction, interruption handling, confirmed quote revisions and isolated review are the scope of this implementation. The local tests simulate the provider. A live call requires separate Twilio configuration.

## Verify the build

```sh
npm run typecheck
npm run build
npm test
npm run check:staging
```

The tests cover corrected quotes, ambiguous prices, duplicate requests, stale decisions, interrupted model calls, database restarts and signed voice events. The automated suite uses no paid provider requests. See [the service guide](docs/voice-service.md) for Docker checks, optional model testing and staging configuration.

| Folder | Purpose |
| --- | --- |
| [src](src/) | Quote logic, SQLite and DynamoDB storage, voice adapter and server entry points |
| [public](public/) | Local operator interface and original illustration |
| [tests](tests/) | Domain, HTTP, WebSocket and model tests |
| [scripts](scripts/) | Isolated container checks and optional model verification |

## Privacy and limits

Use fictional information only. The typed walkthrough simulates approval. The opt-in inbox authenticates a single owner for one configured work order. It cannot prove a caller is an authorized contractor. Before using real data, add verified work-order assignment, managed identities, caller consent, retention limits, backups and operational monitoring. See the service guide for the single-process storage constraint. Keep keys, call data and recordings out of commits and issues.

## License

[MIT](LICENSE) · Copyright 2026 HandL Digital
