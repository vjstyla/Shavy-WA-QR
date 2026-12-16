# shavy-wa-qr

First-party, standalone **WhatsApp Web QR Engine** for **ShavyCRM**, powered by `@whiskeysockets/baileys`, Express, and persistent multi-file session storage.

## Architecture

- **Persistent Sessions (`./sessions/<instanceKey>`):** Stores Baileys multi-file credentials (`creds.json` + keys) alongside `session-meta.json` (`webhookUrl`, `webhookApiKey`, `syncHistory`, `ignoreGroups`) so paired WhatsApp sessions auto-restore across restarts.
- **Event & Webhook Pipeline:**
  - `connection.update` — Generates QR Data URIs during pairing, reconnects automatically on transient closes / `restartRequired`, clears invalid auth state on `loggedOut` (`401`), and notifies ShavyCRM with `CONNECTION_UPDATE`.
  - `messages.upsert` & `messaging-history.set` — Buffers up to 200 recent messages per session and forwards `MESSAGES_UPSERT` / `MESSAGES_SET` payloads to ShavyCRM's `/api/webhooks/whatsapp-qr` with both `apikey` header and `?apikey=` query parameter authentication.
- **Zero-Trust Auth:** All `/sessions/*` endpoints require `x-api-key`, `apikey`, or `Authorization: Bearer <WA_QR_ENGINE_API_KEY>` verified with timing-safe comparison.

## Environment Variables

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | No | `4000` | HTTP port for the Express server |
| `WA_QR_ENGINE_API_KEY` | **Yes** | — | Shared secret matching `WA_QR_ENGINE_API_KEY` in ShavyCRM |
| `SESSIONS_DIR` | No | `./sessions` | Directory where per-instance Baileys auth state is stored |
| `DEFAULT_WEBHOOK_URL` | No | — | Optional fallback ShavyCRM webhook URL |

## API Endpoints

- `GET /health` — Unauthenticated healthcheck (`{ ok, service, activeSessions }`).
- `POST /sessions/connect` — Starts or resumes a Baileys socket for `instanceKey`, storing `webhookUrl` / `webhookApiKey` and returning `{ instanceKey, state, status, connected, qrCodeBase64, phoneNumber }`.
- `GET /sessions/:instanceKey/status` — Returns live state (`CONNECTED` | `QR_PENDING` | `DISCONNECTED`), QR Data URI, and linked `phoneNumber`; updates `webhookUrl` if passed.
- `POST /sessions/:instanceKey/sync` — Pushes buffered recent messages (`limit`, default `50`) to ShavyCRM via `MESSAGES_SET` and returns them in the response.
- `POST /sessions/:instanceKey/send` — Sends text (`text`) or media (`mediaUrl`, `mediaType`, `caption`, `fileName`) via `sock.sendMessage`.
- `DELETE /sessions/:instanceKey` — Logs out cleanly, closes the socket, and deletes `./sessions/<instanceKey>`.

## Local Development

```bash
npm install
cp .env.example .env
# Set WA_QR_ENGINE_API_KEY in .env
npm start
```

## Docker & Coolify Deployment

1. Deploy this repository as a **Dockerfile** service on Coolify (exposes port `4000`).
2. Attach a **persistent volume** mounted at `/app/sessions` so paired WhatsApp sessions survive container rebuilds and redeployments.
3. Configure environment variables:
   - `PORT=4000`
   - `WA_QR_ENGINE_API_KEY=<strong-random-secret>`
   - `SESSIONS_DIR=/app/sessions`
4. In ShavyCRM, set `WA_QR_ENGINE_URL` to this service's URL (public HTTPS or internal Coolify URL) and `WA_QR_ENGINE_API_KEY` to the exact same secret.
