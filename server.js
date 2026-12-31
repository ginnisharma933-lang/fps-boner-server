// FPS BONER multiplayer relay server
// Node + ws. Rooms with 6-letter codes, up to 10 humans, persistent lobby,
// host-authoritative relay (broadcast + addressed messages), bots toggle /
// settings sync, ping. Game logic stays on the host client; this server
// only routes messages and keeps the room/lobby alive between matches.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const MAX_HUMANS = 10;
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'; // no I/L/O lookalikes
const MODE_CAPACITY = { classic: 2, deathmatch: 10, tdm: 10, bomb: 6 };

const rooms = new Map(); // code -> room
let nextId = 1;

function makeCode() {
  for (let tries = 0; tries < 100; tries++) {
    let code = '';
    for (let i = 0; i < 6; i++) code += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)];
    if (!rooms.has(code)) return code;
  }
  throw new Error('could not allocate room code');
}

function clampCapacity(mode, capacity) {
  const fallback = MODE_CAPACITY[mode] || MAX_HUMANS;
  const n = Number.isFinite(capacity) ? Math.floor(capacity) : fallback;
  return Math.max(2, Math.min(MAX_HUMANS, n));
}

function publicMember(m) {
  return { id: m.id, slot: m.slot, name: m.name, team: m.team, host: m.id === m.room.hostId };
}
function roomState(room) {
  return {
    code: room.code,
    settings: room.settings,
    started: room.started,
    members: [...room.members.values()].map(publicMember),
  };
}
function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj, exceptId) {
  for (const m of room.members.values()) {
    if (m.id !== exceptId) send(m.ws, obj);
  }
}
function balancedTeam(room) {
  let a = 0, b = 0;
  for (const m of room.members.values()) (m.team === 'B' ? b++ : a++);
  return a <= b ? 'A' : 'B';
}
function freeSlot(room) {
  const used = new Set([...room.members.values()].map((m) => m.slot));
  for (let s = 0; s < MAX_HUMANS; s++) if (!used.has(s)) return s;
  return -1;
}

function leaveRoom(member, notify = true) {
  const room = member.room;
  if (!room) return;
  room.members.delete(member.id);
  member.room = null;
  if (room.members.size === 0) {
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === member.id) {
    room.hostId = [...room.members.values()][0].id; // host migration
  }
  if (notify) broadcast(room, { type: 'memberLeft', id: member.id, ...roomState(room) });
}

function handle(ws, msg) {
  const me = ws.member;
  switch (msg.type) {
    case 'ping':
      send(ws, { type: 'pong', t: msg.t, serverTime: Date.now() });
      return;

    case 'create': {
      if (me.room) leaveRoom(me);
      const mode = typeof msg.mode === 'string' ? msg.mode : 'classic';
      const room = {
        code: makeCode(),
        hostId: me.id,
        members: new Map(),
        started: false,
        settings: {
          mode,
          map: typeof msg.map === 'string' ? msg.map : 'desert',
          botsOn: msg.botsOn !== false,
          capacity: clampCapacity(mode, msg.capacity),
        },
      };
      me.name = String(msg.name || 'Player').slice(0, 24);
      me.team = 'A';
      me.slot = 0;
      me.room = room;
      room.members.set(me.id, me);
      rooms.set(room.code, room);
      send(ws, { type: 'created', you: publicMember(me), ...roomState(room) });
      return;
    }

    case 'join': {
      const code = String(msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(ws, { type: 'error', message: 'Room not found. Check the code.' });
      if (room.members.size >= room.settings.capacity) {
        return send(ws, { type: 'error', message: 'Room is full.' });
      }
      if (me.room) leaveRoom(me);
      me.name = String(msg.name || 'Player').slice(0, 24);
      me.team = balancedTeam(room);
      me.slot = freeSlot(room);
      me.room = room;
      room.members.set(me.id, me);
      send(ws, { type: 'joined', you: publicMember(me), ...roomState(room) });
      broadcast(room, { type: 'memberJoined', member: publicMember(me), ...roomState(room) }, me.id);
      return;
    }

    case 'settings': { // host only: mode/map/bots toggle/capacity, synced to lobby
      const room = me.room;
      if (!room || room.hostId !== me.id) return;
      if (typeof msg.mode === 'string') room.settings.mode = msg.mode;
      if (typeof msg.map === 'string') room.settings.map = msg.map;
      if (typeof msg.botsOn === 'boolean') room.settings.botsOn = msg.botsOn;
      room.settings.capacity = clampCapacity(room.settings.mode, msg.capacity ?? room.settings.capacity);
      // Re-balance teams for the new mode/settings.
      let i = 0;
      for (const m of room.members.values()) m.team = i++ % 2 === 0 ? 'A' : 'B';
      broadcast(room, { type: 'settings', ...roomState(room) });
      return;
    }

    case 'start': { // host starts the match; room + lobby persist afterwards
      const room = me.room;
      if (!room || room.hostId !== me.id) return;
      room.started = true;
      broadcast(room, { type: 'started', ...roomState(room) });
      return;
    }

    case 'toLobby': { // match over -> everyone back to the SAME room/lobby
      const room = me.room;
      if (!room || room.hostId !== me.id) return;
      room.started = false;
      broadcast(room, { type: 'lobby', ...roomState(room) });
      return;
    }

    case 'relay': { // host-authoritative game traffic: broadcast or addressed
      const room = me.room;
      if (!room) return;
      const out = { type: 'relay', from: me.id, fromSlot: me.slot, payload: msg.payload };
      if (msg.to != null) {
        const target = [...room.members.values()].find((m) => m.id === msg.to || m.slot === msg.to);
        if (target && target.id !== me.id) send(target.ws, out);
      } else {
        broadcast(room, out, me.id);
      }
      return;
    }

    case 'leave':
      leaveRoom(me);
      send(ws, { type: 'left' });
      return;

    default:
      send(ws, { type: 'error', message: 'Unknown message type.' });
  }
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp3': 'audio/mpeg', '.svg': 'image/svg+xml' };
const PUBLIC_DIR = path.join(__dirname, 'public');
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, game: 'FPS BONER relay', rooms: rooms.size }));
  }
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { // SPA fallback to game
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, d2) => {
        if (e2) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(d2);
      });
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.member = { id: nextId++, name: 'Player', team: 'A', slot: -1, room: null, ws };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg && typeof msg.type === 'string') handle(ws, msg);
  });
  ws.on('close', () => leaveRoom(ws.member));
  ws.on('error', () => leaveRoom(ws.member));
  send(ws, { type: 'hello', id: ws.member.id });
});

// Drop dead connections so lobbies don't fill with ghosts.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, () => console.log(`FPS BONER relay listening on :${PORT}`));
