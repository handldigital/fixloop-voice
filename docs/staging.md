# Releasing the voice service to ECS

This build supports one staging task and fictional repairs. Use a reviewed Linux amd64 image pinned by digest. Keep the previous task definition and image for rollback. Do not add runtime secrets to the build or workflow.

## Before switching tasks

1. Configure a dedicated on-demand DynamoDB table with string partition key `pk`, string sort key `sk` and optional TTL on `expiresAt` in Unix seconds. Set `DYNAMODB_TABLE` and `AWS_REGION` on the task. Remove `DATABASE_PATH`. ECS refuses to start without the table.
2. Grant the **task role** `dynamodb:GetItem`, `dynamodb:Query`, `dynamodb:PutItem` and `dynamodb:DeleteItem` on this table only. See [IAM for DynamoDB transactions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html). The SDK uses task credentials. The **execution role** needs access to the specific secrets injected at startup.
3. Preserve `PUBLIC_BASE_URL`, `PORT` (8080), `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `VOICE_AI`. For model assistance set `OPENAI_API_KEY` and an approved `OPENAI_MODEL`. Inject `OWNER_USERNAME` and exactly one of `OWNER_PASSWORD` or `OWNER_PASSWORD_HASH` through secret references. Supply only known proxy IP addresses in `TRUSTED_PROXY_IPS`.
4. Start with callbacks, monitoring, practice and judge routes disabled. Preserve existing inbound and SMS routing. Check the [voice guide](voice-service.md) and the [opt-in callback and supervision checklist](repair-rehearsal.md#supervising-a-consented-test-callback) before enabling any additional paths.
5. Drain active sessions and stop the previous writer before starting the replacement. Plan a maintenance window. Old in-memory data does not migrate. The new task reconstructs a bounded staging dataset from one partition at startup. The service checks the partition revision on every write and stops serving after a failed transaction or a writer conflict. Never scale above one task with this design.

## Release checks

- Wait for both `GET /health` and `GET /ready` to return 200. Verify the correct digest, owner sign-in and rejection of unauthenticated inbox requests. Confirm there are no storage errors. If readiness fails, drain the new task and restore the previous compatible task definition. Preserve the table and reconcile any pending decisions before opening traffic.
- With synthetic traffic, verify one signed webhook retry yields one call. Correct a quote before approval. Check the old amount is ineligible, and verify the corrected amount and single decision survive a clean restart. A restart ends live calls and invalidates login sessions and judge codes.
- A configured listener logs a JSON `voice_activity` record every minute with `activeCalls`, `ownerSessions` and `lastActivity` (Unix milliseconds). Health polling does not reset activity. For external scaling automation require fresh samples, zero calls and sessions, and at least 30 minutes idle. Block new sessions, then recheck before shutdown. Missing telemetry must inhibit shutdown. Scaling to zero prevents inbound calls.
- Use scheduled supervised test windows. Keep automated scale-in disabled until the idle checks and draining have been tested. Run the first real call only after the operator confirms readiness and the participant agrees.

## Repeatable local verification

The [checks workflow](../.github/workflows/checks.yml) starts an isolated DynamoDB Local container. The scripts below use an ephemeral test table on loopback. They do not read cloud credentials. Supply the mapped local port after building the server.

```sh
npm run check:staging
node --import tsx scripts/check-dynamo.ts "$local_port"
node --import tsx scripts/check-staging.ts "$local_port"
```

The stale-writer test deliberately causes a conditional transaction failure. Its isolated writer must stop serving while the current writer retains the corrected approval.
