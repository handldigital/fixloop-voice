# FixLoop Voice

**A contractor changes a repair quote mid-call. Which amount reaches the property owner?**

FixLoop Voice reads the new total back to the contractor, waits for confirmation and lets the owner review the latest confirmed version. If the contractor revises it again, the old approval request expires.

[Try it locally](#try-it-locally) · [How it works](#how-it-works) · [Voice setup](docs/voice-service.md) · [MIT license](LICENSE)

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

The walkthrough uses one fictional work order created in memory for each new session. The default local database persists the session in an ignored file under `.data/`. Use `DATABASE_PATH=:memory: npm start` for disposable sessions on macOS or Linux. Reset starts a new session and leaves previous records in the configured store.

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
  J --> K[Private local owner review]
  K -->|Check version again| L[Approve or decline]
```

- **Voice.** A signed inbound webhook returns TwiML. ConversationRelay handles speech recognition and playback. The service processes final prompts and cancels outdated responses when callers interrupt.
- **Quote validation.** The parser extracts the price in integer cents. An optional text model can flag unclear totals. The model cannot set the price, confirm it or approve a repair. If classification fails, the agent asks for clarification.
- **Decision integrity.** The service checks the quote version inside a SQLite transaction. Retrying a request with the same ID and payload cannot apply the same change twice.
- **Review.** The local interface shows the transcript, revisions and final decision. The standalone container exposes only the voice and health routes. It records a pending review and has no public owner console.

## What runs where

| Mode | What you can verify |
| --- | --- |
| Local browser | Type both sides of the contractor and owner exercise. The owner decision is simulated on the same device. |
| Local service with a voice connection | Forward the signed voice routes through an approved HTTPS and WebSocket proxy. Review the most recent call privately on the same machine. |
| Linux container | Run the inbound voice listener and health probes. No browser session API is exposed. |

This is a single-work-order project for the [Twilio Voice AI Hackathon](https://twilio.devpost.com/), Track 1. The voice interaction, interruption handling, confirmed quote revisions and isolated review are the scope of this implementation. The local tests simulate the provider. A live call requires separate Twilio configuration.

## Verify the build

```sh
npm run typecheck
npm run build
npm test
```

The tests cover corrected quotes, ambiguous prices, duplicate requests, stale decisions, interrupted model calls, database restarts and signed voice events. The automated suite uses no paid provider requests. See [the service guide](docs/voice-service.md) for Docker checks, optional model testing and staging configuration.

| Folder | Purpose |
| --- | --- |
| [src](src/) | Quote logic, SQLite storage, voice adapter and server entry points |
| [public](public/) | Local operator interface and original illustration |
| [tests](tests/) | Domain, HTTP, WebSocket and model tests |
| [scripts](scripts/) | Isolated container checks and optional model verification |

## Privacy and limits

Use fictional information only. The local review token belongs to the browser session and does not authenticate an independent property owner. Real deployments would need authenticated work-order access, shared storage, caller consent, retention limits and operational monitoring. Keep keys, call data and recordings out of commits and issues.

## License

[MIT](LICENSE) · Copyright 2026 HandL Digital
