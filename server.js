// 五子棋联机服务器 — Render 免费版 + 实时语音 (WebRTC 信令)
// 加密: Render 在边缘终止 TLS, 浏览器走 https/wss; 容器内为普通 HTTP/WebSocket.
// 密码 scrypt + 随机盐, 只存盐+哈希, 永不记明文;
// 加入失败限流; 房主操作凭 hostToken 校验; 背景图只在同房间内转发.
// 语音: 仅做 WebRTC 信令中转 (voice-offer/answer/ice-candidate/join/leave/state),
// 只在同房间内转发给对方, 不记录、不存储信令内容, 语音本身走点对点 DTLS/SRTP, 不经过服务器。
// 运行: npm install && node server.js (Render 会注入 PORT, 监听 0.0.0.0)
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const SSL_CERT = process.env.SSL_CERT || '';
const SSL_KEY = process.env.SSL_KEY || '';

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

// ---------- 静态文件 ----------
function serveStatic(req, res) {
  try {
    let urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (urlPath === '/') urlPath = '/index.html';
    const filePath = path.normalize(path.join(PUBLIC_DIR, urlPath));
    if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(filePath).pipe(res);
  } catch (e) { res.writeHead(500); res.end('Server error'); }
}

let server;
let usingHttps = false;
if (SSL_CERT && SSL_KEY && fs.existsSync(SSL_CERT) && fs.existsSync(SSL_KEY)) {
  server = https.createServer({ cert: fs.readFileSync(SSL_CERT), key: fs.readFileSync(SSL_KEY) }, serveStatic);
  usingHttps = true;
} else {
  server = http.createServer(serveStatic);
  if (SSL_CERT || SSL_KEY) console.warn('[WARN] SSL_CERT/SSL_KEY 未配置或文件不存在, 已回退到 HTTP。Render 部署时留空即可, TLS 由 Render 边缘终止。');
  else console.warn('[INFO] 未配置 SSL 证书, 容器内为 HTTP(ws://)。Render 部署时这是正常的, 对外由 Render 提供 HTTPS/WSS; 自行部署到裸服务器时才需要配证书。');
}

const wss = new WebSocket.Server({ server });

// ---------- 房间与限流 ----------
const rooms = new Map(); // code -> room
const rateLimit = new Map(); // ip -> { count, windowStart, blockedUntil }
// 语音信令类型: 只在同房间内转发给对方, 内容不记日志、不存储
const VOICE_TYPES = new Set(['voice-offer', 'voice-answer', 'voice-ice-candidate', 'voice-join', 'voice-leave', 'voice-state']);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 0/O/1/I, 防看错

function genCode() {
  let code;
  do { code = Array.from({ length: 6 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join(''); }
  while (rooms.has(code));
  return code;
}
function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}
function verifyPassword(password, saltHex, hashHex) {
  try {
    const { hash } = hashPassword(password, saltHex);
    const a = Buffer.from(hash, 'hex'), b = Buffer.from(hashHex, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}
function verifyHostToken(room, token) {
  if (!room || !token || typeof token !== 'string') return false;
  try {
    const a = Buffer.from(token), b = Buffer.from(room.hostToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}
function checkRateLimit(ip) {
  const now = Date.now();
  const e = rateLimit.get(ip) || { count: 0, windowStart: now, blockedUntil: 0 };
  if (e.blockedUntil > now) return false;
  if (now - e.windowStart > 60000) { e.count = 0; e.windowStart = now; }
  rateLimit.set(ip, e);
  return true;
}
function recordWrongPassword(ip) {
  const now = Date.now();
  const e = rateLimit.get(ip) || { count: 0, windowStart: now, blockedUntil: 0 };
  e.count += 1;
  if (e.count >= 5) { e.blockedUntil = now + 60000; e.count = 0; console.log(`[RATE-LIMIT] IP ${ip} 密码错误满 5 次, 封禁 60 秒`); }
  rateLimit.set(ip, e);
}
function clearRateLimit(ip) { rateLimit.delete(ip); }
function getIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (typeof fwd === 'string' ? fwd.split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
}

// ---------- 五子棋逻辑 (服务端权威) ----------
const SIZE = 15;
function newBoard() { return Array.from({ length: SIZE }, () => Array(SIZE).fill(0)); }
function checkWin(board, x, y, color) {
  const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
  for (const [dx, dy] of dirs) {
    let count = 1;
    for (const s of [1, -1]) {
      let nx = x + dx * s, ny = y + dy * s;
      while (nx >= 0 && nx < SIZE && ny >= 0 && ny < SIZE && board[ny][nx] === color) { count++; nx += dx * s; ny += dy * s; }
    }
    if (count >= 5) return true;
  }
  return false;
}
function boardFull(board) { return board.every(row => row.every(c => c !== 0)); }

function roomState(room) {
  return {
    type: 'room_state', roomCode: room.code,
    players: room.players.map(p => ({ nickname: p.nickname, color: p.color, isHost: p.isHost, connected: p.ws.readyState === WebSocket.OPEN })),
    board: room.board, turn: room.turn, status: room.status, winner: room.winner || null,
    moves: room.moves, hasBackground: !!room.background,
  };
}
function broadcast(room, msg, exceptWs) {
  const data = JSON.stringify(msg);
  for (const p of room.players) {
    if (p.ws && p.ws.readyState === WebSocket.OPEN && p.ws !== exceptWs) p.ws.send(data);
  }
}
function send(ws, msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }
function sendError(ws, code, message) { send(ws, { type: 'error', code, message }); }
function sysMsg(room, text) { broadcast(room, { type: 'chat', nickname: '系统', text, system: true, time: new Date().toISOString() }); }

function removePlayerFromRoom(room, player) {
  // 玩家离开/断线: 先通知对方挂断语音, 再移除玩家
  const other = room.players.find(p => p !== player);
  if (other && other.ws && other.ws.readyState === WebSocket.OPEN) {
    send(other.ws, { type: 'voice-leave', nickname: player.nickname });
  }
  room.players = room.players.filter(p => p !== player);
  if (room.players.length === 0) { rooms.delete(room.code); console.log(`[ROOM] ${room.code} 无人, 已删除`); return; }
  if (player.isHost && room.players.length > 0) {
    // 房主离开, 把房主身份与新 token 交给剩下的人
    const next = room.players[0];
    next.isHost = true;
    room.hostToken = crypto.randomBytes(32).toString('hex');
    send(next.ws, { type: 'host_transfer', hostToken: room.hostToken, message: '房主已离开, 你现在是房主' });
  }
  if (room.status === 'playing') { room.status = 'waiting'; }
  broadcast(room, roomState(room));
}

// ---------- WebSocket ----------
wss.on('connection', (ws, req) => {
  const ip = getIp(req);
  ws._ip = ip; ws._room = null; ws._player = null;
  console.log(`[WS] 新连接 ${ip} (${usingHttps ? 'wss' : 'ws'})`);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { sendError(ws, 'BAD_MESSAGE', '消息格式错误'); return; }
    if (!msg || typeof msg.type !== 'string') { sendError(ws, 'BAD_MESSAGE', '消息格式错误'); return; }

    // ---- 创建房间 ----
    if (msg.type === 'create') {
      const nickname = String(msg.nickname || '').trim().slice(0, 20) || '玩家';
      const password = String(msg.password || '');
      const wantColor = msg.color === 'white' ? 'white' : msg.color === 'random' ? 'random' : 'black';
      if (password.length < 4 || password.length > 64) { sendError(ws, 'BAD_PASSWORD', '房间密码至少 4 位, 最多 64 位'); return; }
      const code = genCode();
      const { salt, hash } = hashPassword(password);
      const color = wantColor === 'random' ? (crypto.randomInt(2) === 0 ? 'black' : 'white') : wantColor;
      const hostToken = crypto.randomBytes(32).toString('hex');
      const room = {
        code, salt, hash, hostToken, background: null,
        board: newBoard(), moves: [], turn: 'black', status: 'waiting', winner: null, players: [],
      };
      const player = { ws, nickname, color, isHost: true };
      room.players.push(player);
      rooms.set(code, room);
      ws._room = room; ws._player = player;
      console.log(`[ROOM] ${code} 创建, 房主 ${nickname} (${color}) 来自 ${ip}`);
      send(ws, { type: 'created', roomCode: code, hostToken, color, isHost: true });
      send(ws, roomState(room));
      return;
    }

    // ---- 加入房间 ----
    if (msg.type === 'join') {
      const code = String(msg.roomCode || '').trim().toUpperCase();
      const nickname = String(msg.nickname || '').trim().slice(0, 20) || '玩家';
      const password = String(msg.password || '');
      if (!checkRateLimit(ip)) { sendError(ws, 'RATE_LIMITED', '密码错误次数过多, 请 60 秒后再试'); return; }
      const room = rooms.get(code);
      if (!room) { sendError(ws, 'ROOM_NOT_FOUND', '房间不存在, 请检查房间号'); return; }
      if (room.players.length >= 2) { sendError(ws, 'ROOM_FULL', '房间已满 (2 人)'); return; }
      if (!verifyPassword(password, room.salt, room.hash)) {
        recordWrongPassword(ip);
        sendError(ws, 'WRONG_PASSWORD', '房间密码错误');
        return;
      }
      clearRateLimit(ip);
      const hostColor = room.players[0].color;
      const color = hostColor === 'black' ? 'white' : 'black';
      const player = { ws, nickname, color, isHost: false };
      room.players.push(player);
      ws._room = room; ws._player = player;
      if (room.status === 'waiting' && room.players.length === 2) room.status = 'playing';
      console.log(`[ROOM] ${code} ${nickname} (${color}) 加入, 来自 ${ip}`);
      send(ws, { type: 'joined', roomCode: code, color, isHost: false });
      broadcast(room, roomState(room));
      sysMsg(room, `${nickname} 加入了房间, 黑棋先行`);
      if (room.background) send(ws, { type: 'background', dataUrl: room.background, nickname: room.players[0].nickname });
      return;
    }

    // 以下消息都必须已在房间内
    const room = ws._room, player = ws._player;
    if (!room || !player) { sendError(ws, 'NOT_IN_ROOM', '请先创建或加入房间'); return; }

    // ---- 落子 (服务端权威校验) ----
    if (msg.type === 'move') {
      const x = Number(msg.x), y = Number(msg.y);
      if (room.status !== 'playing') { sendError(ws, 'NOT_PLAYING', '对局未开始, 等对方加入'); return; }
      if (room.turn !== player.color) { sendError(ws, 'NOT_YOUR_TURN', '还没轮到你'); return; }
      if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= SIZE || y < 0 || y >= SIZE) { sendError(ws, 'BAD_MOVE', '落子位置无效'); return; }
      if (room.board[y][x] !== 0) { sendError(ws, 'CELL_TAKEN', '这个位置已经有棋子了'); return; }
      const val = player.color === 'black' ? 1 : 2;
      room.board[y][x] = val;
      room.moves.push({ x, y, color: player.color, nickname: player.nickname });
      const last = room.moves[room.moves.length - 1];
      if (checkWin(room.board, x, y, val)) {
        room.status = 'finished'; room.winner = player.color;
        broadcast(room, { type: 'move', x, y, color: player.color, nickname: player.nickname, moves: room.moves.length });
        broadcast(room, { type: 'win', winner: player.color, nickname: player.nickname, x, y });
        console.log(`[GAME] ${room.code} ${player.nickname} (${player.color}) 获胜, ${room.moves.length} 手`);
      } else if (boardFull(room.board)) {
        room.status = 'finished'; room.winner = 'draw';
        broadcast(room, { type: 'move', x, y, color: player.color, nickname: player.nickname, moves: room.moves.length });
        broadcast(room, { type: 'draw' });
      } else {
        room.turn = player.color === 'black' ? 'white' : 'black';
        broadcast(room, { type: 'move', x, y, color: player.color, nickname: player.nickname, moves: room.moves.length });
        broadcast(room, roomState(room));
      }
      return;
    }

    // ---- 聊天 (只在同房间内转发) ----
    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 500);
      if (!text) return;
      broadcast(room, { type: 'chat', nickname: player.nickname, text, system: false, time: new Date().toISOString() });
      return;
    }

    // ---- 实时语音信令 (只在同房间内转发给对方, 不存、不记内容) ----
    // 语音本身走 WebRTC 点对点加密 (DTLS/SRTP), 不经过本服务器; 本服务器只转发送给对方的
    // offer/answer/ICE, 且从不记录信令内容 (只记一条"转发了某类信令"的日志, 不含任何载荷)。
    if (VOICE_TYPES.has(msg.type)) {
      // 必须两人都在, 且对局在 waiting/playing 状态才转发; 否则直接丢弃
      if (room.status !== 'waiting' && room.status !== 'playing') return;
      const other = room.players.find(p => p !== player);
      if (!other || !other.ws || other.ws.readyState !== WebSocket.OPEN) return;
      // 信令载荷 (SDP/ICE) 很小; 超大报文直接丢弃, 防滥用
      if (raw.length > 32768) return;
      if (msg.type === 'voice-offer' || msg.type === 'voice-answer') {
        if (!msg.sdp || typeof msg.sdp.type !== 'string' || typeof msg.sdp.sdp !== 'string') return;
      } else if (msg.type === 'voice-ice-candidate') {
        if (msg.candidate !== null && (typeof msg.candidate !== 'object' || typeof msg.candidate.candidate !== 'string')) return;
      } else if (msg.type === 'voice-state') {
        if (typeof msg.muted !== 'boolean') return;
      }
      // 只转发给对方, 附上发送者昵称; 绝不把载荷写进日志或存起来
      const relay = { type: msg.type, nickname: player.nickname };
      if (msg.sdp) relay.sdp = msg.sdp;
      if ('candidate' in msg) relay.candidate = msg.candidate;
      if (typeof msg.muted === 'boolean') relay.muted = msg.muted;
      send(other.ws, relay);
      console.log(`[VOICE] ${room.code} 转发 ${msg.type} (${player.nickname} -> ${other.nickname})`);
      return;
    }

    // ---- 悔棋 ----
    if (msg.type === 'undo_request') {
      if (room.moves.length === 0) { sendError(ws, 'NO_MOVES', '还没有落子, 不能悔棋'); return; }
      const other = room.players.find(p => p !== player);
      if (!other) { sendError(ws, 'NO_OPPONENT', '对方不在房间'); return; }
      send(other.ws, { type: 'undo_request', nickname: player.nickname });
      return;
    }
    if (msg.type === 'undo_response') {
      const other = room.players.find(p => p !== player);
      if (!other) return;
      if (msg.accept) {
        // 悔两手 (双方各一手), 恢复到对方落子前; 若只有一手则只悔一手
        const n = room.moves.length >= 2 ? 2 : 1;
        for (let i = 0; i < n; i++) { const m = room.moves.pop(); if (m) room.board[m.y][m.x] = 0; }
        room.status = 'playing'; room.winner = null;
        room.turn = room.moves.length ? (room.moves[room.moves.length - 1].color === 'black' ? 'white' : 'black') : 'black';
        broadcast(room, { type: 'undo_result', accept: true, nickname: player.nickname });
        broadcast(room, roomState(room));
      } else {
        send(other.ws, { type: 'undo_result', accept: false, nickname: player.nickname });
      }
      return;
    }

    // ---- 重新开始 ----
    if (msg.type === 'rematch_request') {
      const other = room.players.find(p => p !== player);
      if (!other) { // 只有一人时直接重开
        room.board = newBoard(); room.moves = []; room.turn = 'black'; room.status = 'playing'; room.winner = null;
        broadcast(room, roomState(room)); return;
      }
      send(other.ws, { type: 'rematch_request', nickname: player.nickname });
      return;
    }
    if (msg.type === 'rematch_response') {
      const other = room.players.find(p => p !== player);
      if (!other) return;
      if (msg.accept) {
        room.board = newBoard(); room.moves = []; room.turn = 'black'; room.status = 'playing'; room.winner = null;
        // 换边: 公平起见, 上局黑棋这局执白
        for (const p of room.players) p.color = p.color === 'black' ? 'white' : 'black';
        broadcast(room, { type: 'rematch_result', accept: true, nickname: player.nickname });
        broadcast(room, roomState(room));
        sysMsg(room, '新一局开始, 已换边, 黑棋先行');
      } else {
        send(other.ws, { type: 'rematch_result', accept: false, nickname: player.nickname });
      }
      return;
    }

    // ---- 认输 ----
    if (msg.type === 'resign') {
      if (room.status !== 'playing') return;
      room.status = 'finished';
      const winner = player.color === 'black' ? 'white' : 'black';
      room.winner = winner;
      const w = room.players.find(p => p.color === winner);
      broadcast(room, { type: 'win', winner, nickname: w ? w.nickname : winner, resign: true, loser: player.nickname });
      broadcast(room, roomState(room));
      return;
    }

    // ---- 房主换背景 (仅房主, 只发同房间) ----
    if (msg.type === 'background') {
      if (!verifyHostToken(room, msg.hostToken)) { sendError(ws, 'NOT_HOST', '只有房主可以更换棋盘背景'); return; }
      const dataUrl = String(msg.dataUrl || '');
      const m = dataUrl.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!m) { sendError(ws, 'BAD_IMAGE', '只支持 JPG / PNG / WebP 图片'); return; }
      const bytes = Buffer.from(m[2], 'base64');
      if (bytes.length > 2 * 1024 * 1024) { sendError(ws, 'IMAGE_TOO_LARGE', '图片不能超过 2MB'); return; }
      room.background = dataUrl;
      broadcast(room, { type: 'background', dataUrl, nickname: player.nickname });
      console.log(`[ROOM] ${room.code} 房主更换了棋盘背景 (${m[1]}, ${(bytes.length / 1024).toFixed(0)}KB)`);
      return;
    }
    if (msg.type === 'background_reset') {
      if (!verifyHostToken(room, msg.hostToken)) { sendError(ws, 'NOT_HOST', '只有房主可以恢复默认背景'); return; }
      room.background = null;
      broadcast(room, { type: 'background_reset' });
      return;
    }

    // ---- 房主踢人 ----
    if (msg.type === 'kick') {
      if (!verifyHostToken(room, msg.hostToken)) { sendError(ws, 'NOT_HOST', '只有房主可以踢人'); return; }
      const other = room.players.find(p => p !== player);
      if (!other) { sendError(ws, 'NO_OPPONENT', '房间里没有别人'); return; }
      send(other.ws, { type: 'kicked', message: '你被房主移出了房间' });
      removePlayerFromRoom(room, other);
      try { other.ws.close(); } catch {}
      return;
    }

    if (msg.type === 'leave') { removePlayerFromRoom(room, player); ws._room = null; ws._player = null; return; }

    sendError(ws, 'UNKNOWN_TYPE', '未知消息类型');
  });

  ws.on('close', () => {
    if (ws._room && ws._player) {
      const room = ws._room, player = ws._player;
      console.log(`[WS] ${player.nickname} 离开房间 ${room.code}`);
      sysMsg(room, `${player.nickname} 离开了房间`);
      removePlayerFromRoom(room, player);
    }
  });
  ws.on('error', () => {});
});

server.listen(PORT, HOST, () => {
  console.log(`五子棋服务器已启动: ${usingHttps ? 'https' : 'http'}://${HOST === '0.0.0.0' ? '你的服务器IP' : HOST}:${PORT}`);
  console.log(`WebSocket: ${usingHttps ? 'wss' : 'ws'}://${HOST === '0.0.0.0' ? '你的服务器IP' : HOST}:${PORT} (${usingHttps ? '已加密 WSS' : '未加密, 仅限 localhost 测试'})`);
  if (!usingHttps) console.log('[INFO] 容器内 HTTP, 对外 HTTPS/WSS 由 Render 边缘提供; 自行部署到裸服务器时才需要配证书。');
});
