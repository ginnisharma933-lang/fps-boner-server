# FPS BONER — Multiplayer Relay Server

WebSocket relay for FPS BONER multiplayer. Rooms with 6-letter codes, up to
10 humans, persistent lobby (same room/code after a match — no rejoining),
host-authoritative relay (broadcast + addressed messages), bots on/off and
mode/map settings sync, ping/pong.

Game logic runs on the host player's phone; this server only routes
messages and keeps rooms alive.

## Deploy free on Render (one time, ~2 minutes)

1. Go to <https://render.com> and sign up / log in **with GitHub**.
2. Click **New +** → **Web Service**.
3. Connect the GitHub repo **`fps-boner-server`** (Render reads
   `render.yaml` automatically — free plan, `npm install`, `npm start`).
4. Click **Create Web Service** and wait for the deploy to go green.
5. Copy your server URL, e.g. `https://fps-boner-server.onrender.com`.
   The game connects to the same address with `wss://`:
   `wss://fps-boner-server.onrender.com`

Note: Render's free tier sleeps after ~15 minutes idle, so the first
connection of a session can take ~30–60 seconds to wake up. After that
it's fast.

## Run locally

```bash
npm install
npm start          # listens on PORT (default 8080)
```

Health check: `GET /` → `{"ok":true,"game":"FPS BONER relay","rooms":0}`

## Protocol (JSON over WebSocket)

Client → server:

| type       | fields                                   | notes |
|------------|------------------------------------------|-------|
| `create`   | `name, mode, map, botsOn, capacity`      | creates room, you are host |
| `join`     | `code, name`                             | 6-letter room code |
| `settings` | `mode, map, botsOn, capacity`            | host only, synced to lobby |
| `start`    | —                                        | host starts match |
| `toLobby`  | —                                        | host: match over, back to same lobby |
| `relay`    | `payload, to?`                           | broadcast, or addressed by member id/slot |
| `ping`     | `t`                                      | answered with `pong {t, serverTime}` |
| `leave`    | —                                        | leave room (only way to disconnect) |

Server → client: `hello`, `created`, `joined`, `memberJoined`,
`memberLeft`, `settings`, `started`, `lobby`, `relay {from, fromSlot,
payload}`, `pong`, `left`, `error {message}`.

Modes/capacity: `classic` 2, `deathmatch` 10, `tdm` 10, `bomb` 6
(hard cap 10 humans). Teams auto-balance A/B. If the host disconnects,
host migrates to the next player and the room stays alive.
