# ShavyCRM WhatsApp QR Bridge

First-party, standalone **WhatsApp Web QR Engine** for **ShavyCRM**, powered by **Node.js** (`>=20`), **Express**, and **`@whiskeysockets/baileys` (`^7.2.3`)** with persistent multi-file session storage.

---

## Architecture

- **Persistent Sessions (`/app/sessions/<instanceKey>/`):**
  - Stores Baileys multi-file auth credentials (`creds.json` + Signal keys), `session-meta.json` (`webhookUrl`, `webhookApiKey`, `syncHistory`, `ignoreGroups`), and `cache.json` (`lidToPhone`, `contactNames`, and the latest `200` `recentMessages`) so paired WhatsApp sessions, identity mappings, and sync buffers survive container restarts.
- **Event & Webhook Pipeline:**
  - `connection.update` — Generates QR Data URIs (`qrCodeBase64`) during pairing, reconnects automatically on transient closes / `restartRequired`, clears invalid auth state on `loggedOut` (`401`), and notifies ShavyCRM with `CONNECTION_UPDATE`.
  - `contacts.upsert`, `contacts.update`, `chats.upsert`, `chats.update`, `lid-mapping.update` — Captures `@lid` ↔ `@s.whatsapp.net` phone mappings and contact/push names into `cache.json`.
  - `messages.upsert` & `messaging-history.set` — Filters displayable content, enriches media/identity, buffers up to `200` recent messages per session, and forwards `MESSAGES_UPSERT` / `MESSAGES_SET` payloads to ShavyCRM's `/api/webhooks/whatsapp-qr` with `apikey` / `x-api-key` headers and `?apikey=` query auth (masking secrets in logs and retrying once on `5xx`/network errors).
- **Zero-Trust Auth:** All `/sessions/*` and `/instance/*` endpoints require `x-api-key`, `apikey`, or `Authorization: Bearer <WA_QR_ENGINE_API_KEY>` verified with timing-safe comparison.

---

## Environment Variables & Networking

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `4000` | HTTP port for the Express server |
| `WA_QR_ENGINE_API_KEY` | **Yes** | — | Shared secret matching `WA_QR_ENGINE_API_KEY` in ShavyCRM |
| `SESSIONS_DIR` | No | `./sessions` | Directory where per-instance Baileys auth state & `cache.json` are stored (`/app/sessions` in Docker) |
| `DEFAULT_WEBHOOK_URL` | No | — | Optional fallback ShavyCRM webhook URL (also supports `SHAVYCRM_WEBHOOK_URL`) |

- **Ports & Reverse Proxy:** Container listens on `4000`, bound on the host as `127.0.0.1:4000:4000` behind Nginx/HTTPS (`https://wa-qr.shavycrm.tech`).

---

## API Endpoints

*(All `/sessions/*` endpoints also support `/instance/*` compatibility aliases.)*

- `GET /health` — Unauthenticated healthcheck (`{ ok, service, activeSessions }`).
- `POST /sessions/connect` (`GET /sessions/connect/:instanceKey`) — Starts or resumes a Baileys socket for `instanceKey`, storing `webhookUrl` / `webhookApiKey` and returning `{ instanceKey, state, status, connected, qrCodeBase64, phoneNumber }`.
- `GET /sessions/:instanceKey/status` — Returns live state (`CONNECTED` | `QR_PENDING` | `DISCONNECTED`), QR Data URI, and linked `phoneNumber`; updates `webhookUrl` if passed.
- `POST /sessions/:instanceKey/sync` — Syncs cached messages to ShavyCRM via `MESSAGES_SET` with `syncRange` (`"30d"` default vs. `"all"`) and `limit` (up to `200`), returning `{ ok, instanceKey, syncRange, totalCached, count, messages, webhookResult }`.
- `POST /sessions/:instanceKey/send` — Sends text (`text` / `message` / `content`) or media (`mediaUrl`, `mediaType`, `caption`, `fileName`), resolving `@lid` recipients via `lidToPhone` and `sock.signalRepository?.lidMapping?.getPNForLID(...)`, returning descriptive `{ error, detail, state }` JSON (`400`, `404`, `409`, `422`, `500`) on failures.
- `DELETE /sessions/:instanceKey` — Logs out cleanly, closes the socket, and deletes `/app/sessions/<instanceKey>/`.

---

## Reliability & Media Behavior

- **Non-Fatal Process Guards:** `unhandledRejection` and Baileys/Boom `uncaughtException` guards (`bad-request`, `not-authorized`, `timed out`, `connection closed`) prevent internal Signal retry/socket errors from crashing the Node process.
- **`@lid` & Contact Resolution:** Resolves `@lid` JIDs to `@s.whatsapp.net` phone numbers and caches `pushName` / contact names across `contacts.*`, `chats.*`, `lid-mapping.update`, `messages.upsert`, and `messaging-history.set`.
- **Protocol Frame Filtering:** `isDisplayableMessage` skips internal `protocolMessage`, `senderKeyDistributionMessage`, and context-only frames so they never generate fake `[Media / Sticker]` entries.
- **Media Handling & `.enc` Stripping:** Unwraps nested `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, and `documentWithCaptionMessage` payloads, downloads `imageMessage` / `stickerMessage` (`<= 2MB`) into `data:<mime>;base64,...`, and strips encrypted `mmg.whatsapp.net` / `.enc` URLs when base64 download is skipped or fails.

---

## Local Development

```bash
npm install
cp .env.example .env
# Set WA_QR_ENGINE_API_KEY in .env
npm start
```

---

## Docker, Coolify Deployment & Troubleshooting

1. Deploy this repository as a **Dockerfile** service on Coolify (`Ports Exposes: 4000`, **Ports Mappings:** `127.0.0.1:4000:4000`).
2. Attach a **persistent volume** mounted at `/app/sessions` so paired sessions (`creds.json`, keys, `session-meta.json`, `cache.json`) survive container rebuilds.
3. Configure environment variables:
   - `PORT=4000`
   - `WA_QR_ENGINE_API_KEY=<strong-random-secret>`
   - `SESSIONS_DIR=/app/sessions`
   - `DEFAULT_WEBHOOK_URL=https://<your-crm-domain>/api/webhooks/whatsapp-qr`
4. In ShavyCRM, set `WA_QR_ENGINE_URL=https://<your-wa-qr-domain>` and `WA_QR_ENGINE_API_KEY` to the exact same secret.
5. **Troubleshooting:**
   - **Stale Signal Keys / `bad-request` (`422`):** If an older v6-paired session hits Signal `bad-request` errors when sending, disconnect the channel in ShavyCRM (**Settings → Channels**) and re-scan the QR code once so Baileys v7 establishes fresh LID/Signal keys.
   - **Empty Sync (`0` messages):** WhatsApp Web only pushes chat history during initial pairing or when live messages arrive; `POST /sessions/:instanceKey/sync` replays messages cached in `cache.json` (`30d` or `all`, up to `200`).
