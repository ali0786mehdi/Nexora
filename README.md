# Nexora

A real-time team chat app with a same-origin browser client, public channels and private conversations. The server uses Node.js 24, TypeScript, Express and Socket.IO.

## Run locally

Install Docker with Compose v2 and Node.js 24. Run these commands from a fresh checkout. The first command creates a local environment file with a random signing secret and refuses to overwrite an existing file.

```sh
node -e "const fs=require('node:fs');fs.writeFileSync('.env',fs.readFileSync('.env.example','utf8').replace('JWT_SECRET=', 'JWT_SECRET='+require('node:crypto').randomBytes(48).toString('hex')),{flag:'wx'})"
docker compose up --build
```

Open [localhost:5000](http://localhost:5000) in two separate browser profiles. Create two accounts, create a channel in the first profile and choose Join in the second. Send a message, then select a teammate to start a private chat. Reload to check persistence. The readiness endpoint is [GET /api/health](http://localhost:5000/api/health).

Compose starts PostgreSQL, MongoDB and Redis, applies the Prisma migration, and starts the app and worker. Only the app port is published on loopback. Stop with `docker compose down`. Named volumes retain local data.

## Development and tests

With separate local PostgreSQL, MongoDB and Redis services, set the URLs in .env and use the following commands.

```sh
npm ci
npm run build
npx prisma migrate deploy
npm start
```

Run `npm run worker` in a second terminal. Use `npm run dev` for server hot reload. Run `npm run lint` for formatting checks. Run `npm test` against a disposable running stack. Tests create accounts and messages. Set BASE_URL to override http://127.0.0.1:5000 and SECOND_URL to exercise a second instance sharing all databases, Redis and JWT_SECRET. The optional browser smoke test uses Python Playwright and Chromium.

## Load and recovery checks

GitHub Actions runs a six-client, 72-message burst across two app containers. It checks message delivery for every connected client and reports p95 acknowledgement latency. It then stops the primary app, retries a keyed send on the secondary with the same message ID, verifies continued delivery, restarts the primary, and checks that history has no duplicate and live delivery resumes. Integration tests also cover concurrent channel and DM retries, conflicting payloads, sender isolation and lost acknowledgements without repeated SSE alerts. The browser smoke test discards an acknowledgement and retries the unchanged draft. The databases and Redis stay online for this scenario.

To repeat this check on a disposable local Compose stack, start the stack as above and run:

```sh
npm ci
docker compose run -d --no-deps --name nexora-check-second -p 127.0.0.1:5001:5000 app
NEXORA_DISPOSABLE_STACK=1 node test/operations/recovery.mjs
docker rm -f nexora-check-second
```

The test stops the primary app temporarily and creates six users, a channel, and test messages. Use fresh test data and wait for both health endpoints to respond before running it. The burst is a regression check. Production capacity, load-balancer routing, and database or Redis outages need separate verification.

## Interfaces

All REST routes below use /api/v1. Send JSON and an Authorization bearer token except for authentication. Access tokens last 15 minutes. Refresh cookies are HTTP-only, same-site, rotated on use and valid for seven days. Logout revokes the current refresh cookie. Existing access tokens expire independently.

| Route | Purpose |
|---|---|
| POST /auth/register | username, email, password. Usernames are lowercase, 3–24 letters, digits or underscores. Passwords require 8 characters and at most 72 UTF-8 bytes. |
| POST /auth/login | email and password |
| POST /auth/refresh or /auth/logout | Use the refresh cookie |
| GET /users or /channels | Directory with presence or public channels with membership |
| POST /channels or /channels/:id/join | Create with name or join by ID |
| GET /channels/:id/messages or /dm/:id/messages | Newest first. Use the peer ID for DMs. Pass nextCursor as cursor and limit from 1 to 100. |
| GET /channels/:id/receipts | Per-member last-read timestamps |
| GET /events | Authenticated DM alerts via SSE. Use streaming fetch with a bearer header. |
| POST /uploads or GET /attachments/:id | Request a signed upload with mime and size or a signed download by message ID |
| POST or DELETE /devices | Register or remove an FCM token using the token field |

Connect Socket.IO with auth.token set to the access token. Subscribe with channel:join after obtaining membership. Send message:send with channelId and content, or dm:send with toUserId and content. Include an optional uploaded key and a clientMessageId (UUID). Acknowledgements carry ok and result or code and message. Listen for message:new, dm:new, presence:update and typing:update. Send typing:start, typing:stop and channel:leave with channelId. Use message:read with channelId and messageId.

### Retrying a send

Generate one clientMessageId per logical message and reuse it on every retry, including after a reconnect or a lost acknowledgement. The server enforces uniqueness over the authenticated sender and UUID in MongoDB. A retry with the same conversation, trimmed content and attachment key returns the original message ID and echoes the persisted message only to the requesting socket; it does not broadcast to the recipient or enqueue a second notification. Reusing the key for different content, attachments or a conversation returns IDEMPOTENCY_CONFLICT. Different users can use the same UUID independently. Authorization is still checked on every attempt. Clients without a UUID remain supported but their sends cannot be deduplicated.

The web client retains the UUID and completed upload receipt while the unchanged draft is retried within the same page session. Editing the draft, switching chats, or reloading the page discards that pending send. If an attachment expires before persistence, reselect it to start a new draft. Check history before starting a new logical message when the previous result is unknown.

## Operations

PostgreSQL stores users, hashed refresh sessions, memberships and device registrations. MongoDB stores message documents indexed by conversation and ObjectId, with a partial unique sender/retry-key index initialized before accepting traffic. Existing unkeyed documents are unaffected. Upgrade all app instances before relying on retry safety across the cluster; older instances do not implement the keyed send contract. Redis provides the Socket.IO adapter, expiring presence entries and BullMQ jobs. History is authoritative after a disconnect. Live broadcasts and notification enqueueing are separate from database writes. A crash between them may delay visibility or lose a notification. There is no exactly-once delivery guarantee.

Optional services are disabled by default. Configure only the integrations you use.

- Set SMTP_URL and MAIL_FROM to enable offline DM mail and daily summaries of messages received while offline. The worker also purges expired sessions hourly. JOB_ATTEMPTS defaults to five with exponential backoff.
- Set FIREBASE_PROJECT_ID and supply application default credentials to the worker. An FCM-capable client must register device tokens. The included web client uses sockets.
- Set S3_BUCKET and AWS_REGION with AWS credentials available to the server. Use a private bucket with scoped read/write access. Allow browser PUT from CLIENT_URL with Content-Type and If-None-Match headers in bucket CORS. Signed uploads last five minutes. PNG, JPEG and PDF metadata are checked against the object. MAX_BYTES defaults to 5 MiB. Content scanning and orphan cleanup require separate configuration.

Compose is for local development. Before internet deployment, use managed secrets and authenticated databases, HTTPS with NODE_ENV=production and the exact HTTPS CLIENT_URL, monitored workers, backups and provider tests. Configure trusted proxy addresses for your actual ingress before relying on per-IP limits. Load and failure testing remain necessary. See [the original roadmap](Build_Roadmap.md) and [requirements](Nexora_SRS.docx).

MIT · Ali Mehdi Mirza
