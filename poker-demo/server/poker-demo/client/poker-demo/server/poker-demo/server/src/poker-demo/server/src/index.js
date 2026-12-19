import express from "express";
import cors from "cors";
import { WebSocketServer } from "ws";
import { nanoid } from "nanoid";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "players.json");
const MAX_SEATS = 6;
const STARTING_CHIPS = 1000;
const SMALL_BLIND = 5;
const BIG_BLIND = 10;
const TURN_SECONDS = 60;
const LOBBY_SECONDS = 12;
const NEXT_HAND_SECONDS = 5000;

const app = express();
app.use(cors());
app.use(express.json());
app.get("/health", (_req, res) => res.json({ ok: true, service: "poker-server" }));

const server = app.listen(PORT, () => console.log(`Poker server listening on ${PORT}`));
const wss = new WebSocketServer({ server });

fs.mkdirSync(DATA_DIR, { recursive: true });
let accounts = {};
try {
  if (fs.existsSync(DATA_FILE)) accounts = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
} catch (error) {
  console.error("Could not read player database:", error);
  accounts = {};
}
function saveAccounts() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(accounts, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

const rooms = new Map();
const clients = new Map();
const SUITS = ["h", "d", "c", "s"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"];
const RANK_VALUE = Object.fromEntries(RANKS.map((r, i) => [r, i + 2]));

const send = (ws, type, payload) => {
  if (ws?.readyState === 1) ws.send(JSON.stringify({ type, payload }));
};
const hashPin = (pin) => crypto.createHash("sha256").update(pin).digest("hex");
const pinDigest = (pin, salt) => crypto.scryptSync(pin, salt, 64).toString("hex");
const safeEqual = (a, b) => {
  const aa = Buffer.from(a, "hex"), bb = Buffer.from(b, "hex");
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
};
function profileFor(pin, name) {
  const key = hashPin(pin);
  let account = accounts[key];
  if (account) {
    const candidate = pinDigest(pin, account.salt);
    if (!safeEqual(candidate, account.pinHash)) return null;
    return account;
  }
  const salt = crypto.randomBytes(16).toString("hex");
  account = {
    id: nanoid(14), name: String(name || "Player").trim().slice(0, 24) || "Player",
    pinKey: key, salt, pinHash: pinDigest(pin, salt),
    chips: STARTING_CHIPS, handsPlayed: 0, handsWon: 0, createdAt: Date.now()
  };
  accounts[key] = account;
  saveAccounts();
  return account;
}

function makeDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ r, s });
  return deck;
}
function shuffle(deck) {
  const a = [...deck];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function compareScore(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0, y = b[i] ?? 0;
    if (x !== y) return x - y;
  }
  return 0;
}
function rankFive(cards) {
  const vals = cards.map(c => RANK_VALUE[c.r]).sort((a,b) => b-a);
  const counts = new Map();
  for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
  const groups = [...counts.entries()].sort((a,b) => b[1]-a[1] || b[0]-a[0]);
  const flush = cards.every(c => c.s === cards[0].s);
  const unique = [...new Set(vals)].sort((a,b) => b-a);
  let straightHigh = 0;
  if (unique.length === 5 && unique[0] - unique[4] === 4) straightHigh = unique[0];
  if (unique.join(",") === "14,5,4,3,2") straightHigh = 5;
  if (flush && straightHigh) return [8, straightHigh];
  if (groups[0][1] === 4) return [7, groups[0][0], groups[1][0]];
  if (groups[0][1] === 3 && groups[1][1] === 2) return [6, groups[0][0], groups[1][0]];
  if (flush) return [5, ...vals];
  if (straightHigh) return [4, straightHigh];
  if (groups[0][1] === 3) return [3, groups[0][0], ...groups.slice(1).map(x=>x[0]).sort((a,b)=>b-a)];
  if (groups[0][1] === 2 && groups[1][1] === 2) {
    const pairs = groups.filter(x=>x[1]===2).map(x=>x[0]).sort((a,b)=>b-a);
    return [2, pairs[0], pairs[1], groups.find(x=>x[1]===1)[0]];
  }
  if (groups[0][1] === 2) return [1, groups[0][0], ...groups.slice(1).map(x=>x[0]).sort((a,b)=>b-a)];
  return [0, ...vals];
}
function bestOfSeven(cards) {
  let best = null;
  for (let a=0;a<3;a++) for (let b=a+1;b<4;b++) for (let c=b+1;c<5;c++)
    for (let d=c+1;d<6;d++) for (let e=d+1;e<7;e++) {
      const score = rankFive([cards[a],cards[b],cards[c],cards[d],cards[e]]);
      if (!best || compareScore(score,best)>0) best=score;
    }
  return best;
}
function makeRoom(roomId) {
  return {
    roomId, players: new Map(), order: [], status: "LOBBY", deck: [], community: [],
    pot: 0, handNo: 0, dealerIndex: 0, currentBet: 0, lastRaise: BIG_BLIND,
    turnIndex: -1, turnDeadline: null, acted: new Set(), lobbyTimer: null,
    turnTimer: null, nextTimer: null, lastResult: null
  };
}
function seatPlayers(room) { return room.order.map(id => room.players.get(id)).filter(Boolean); }
function activePlayers(room) { return seatPlayers(room).filter(p => !p.folded); }
function canStillAct(p) { return !p.folded && p.chips > 0; }
function nextIndex(room, from) {
  const n = room.order.length;
  for (let step=1; step<=n; step++) {
    const idx = (from + step + n) % n;
    const p = room.players.get(room.order[idx]);
    if (p && canStillAct(p)) return idx;
  }
  return -1;
}
function publicView(room, viewerId = null) {
  const players = room.order.map((id, seat) => {
    const p = room.players.get(id);
    return {
      playerId: id, name: p.name, chips: p.chips, bet: p.bet, seat,
      folded: !!p.folded, allIn: p.chips === 0 && !p.folded,
      isBot: !!p.isBot, connected: !!p.ws || !!p.isBot,
      cards: id === viewerId && p.hand ? p.hand : (room.status === "SHOWDOWN" || room.status === "END" ? (p.revealed ? p.hand : []) : [])
    };
  });
  const viewer = room.players.get(viewerId);
  return {
    roomId: room.roomId, status: room.status, handNo: room.handNo, pot: room.pot,
    community: room.community, currentBet: room.currentBet, dealerIndex: room.dealerIndex,
    actingPlayerId: room.turnIndex >= 0 ? room.order[room.turnIndex] : null,
    turnDeadline: room.turnDeadline, players, lastResult: room.lastResult,
    yourCards: viewer?.hand || []
  };
}
function sendRoom(room, type = "room_updated") {
  for (const p of room.players.values()) if (p.ws) send(p.ws, type, publicView(room, p.id));
}
function broadcastRoom(room, type, payload) {
  for (const p of room.players.values()) if (p.ws) send(p.ws, type, payload);
}
function persistPlayer(p) {
  if (!p.isBot && p.accountKey && accounts[p.accountKey]) {
    accounts[p.accountKey].chips = p.chips;
    saveAccounts();
  }
}
function clearTurnTimer(room) {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  room.turnTimer = null;
  room.turnDeadline = null;
}
function startTurnTimer(room) {
  clearTurnTimer(room);
  if (room.turnIndex < 0) return;
  room.turnDeadline = Date.now() + TURN_SECONDS * 1000;
  const id = room.order[room.turnIndex];
  const p = room.players.get(id);
  sendRoom(room, "turn");
  room.turnTimer = setTimeout(() => {
    if (room.status === "LOBBY" || room.turnIndex < 0 || room.order[room.turnIndex] !== id) return;
    const owed = Math.max(0, room.currentBet - p.bet);
    applyAction(room, p, owed === 0 ? "check" : "fold", null, true);
  }, TURN_SECONDS * 1000);
  if (p?.isBot) {
    const delay = 900 + crypto.randomInt(1700);
    setTimeout(() => { if (room.turnIndex >= 0 && room.order[room.turnIndex] === id) botAct(room, p); }, delay);
  }
}
function scheduleLobby(room) {
  if (room.lobbyTimer) clearTimeout(room.lobbyTimer);
  room.lobbyTimer = setTimeout(() => {
    if (room.status !== "LOBBY") return;
    const humans = seatPlayers(room).filter(p => !p.isBot && p.ws).length;
    if (humans < 1) return;
    while (room.order.length < MAX_SEATS) {
      const id = `bot_${nanoid(7)}`;
      room.players.set(id, { id, name: `House Bot ${room.order.length}`, chips: STARTING_CHIPS,
        folded: false, hand: [], bet: 0, committed: 0, isBot: true, ws: null, revealed: false });
      room.order.push(id);
    }
    beginHand(room);
  }, LOBBY_SECONDS * 1000);
}
function addBotIfNeeded(room) {
  while (room.order.length < MAX_SEATS) {
    const id = `bot_${nanoid(7)}`;
    room.players.set(id, { id, name: `House Bot ${room.order.length}`, chips: STARTING_CHIPS,
      folded: false, hand: [], bet: 0, committed: 0, isBot: true, ws: null, revealed: false });
    room.order.push(id);
  }
}
function beginHand(room) {
  if (room.nextTimer) clearTimeout(room.nextTimer);
  if (room.order.length < 2) { room.status = "LOBBY"; return; }
  // Play-money rebuy: restore a zero balance before the next hand.
  for (const p of seatPlayers(room)) {
    if (p.chips <= 0) {
      p.chips = STARTING_CHIPS;
      persistPlayer(p);
    }
  }
  room.status = "PREFLOP";
  room.handNo++;
  room.deck = shuffle(makeDeck());
  room.community = [];
  room.pot = 0;
  room.currentBet = 0;
  room.lastRaise = BIG_BLIND;
  room.acted = new Set();
  room.lastResult = null;
  clearTurnTimer(room);
  for (const p of seatPlayers(room)) {
    p.folded = p.chips <= 0;
    p.bet = 0; p.committed = 0; p.revealed = false;
    p.hand = p.folded ? [] : [room.deck.pop(), room.deck.pop()];
  }
  const n = room.order.length;
  const sbIndex = (room.dealerIndex + 1) % n;
  const bbIndex = (room.dealerIndex + 2) % n;
  const sb = room.players.get(room.order[sbIndex]);
  const bb = room.players.get(room.order[bbIndex]);
  const sbPay = Math.min(SMALL_BLIND, sb.chips); sb.chips -= sbPay; sb.bet += sbPay; sb.committed += sbPay; room.pot += sbPay;
  const bbPay = Math.min(BIG_BLIND, bb.chips); bb.chips -= bbPay; bb.bet += bbPay; bb.committed += bbPay; room.pot += bbPay;
  room.currentBet = Math.max(sb.bet, bb.bet);
  room.turnIndex = nextIndex(room, bbIndex);
  sendRoom(room, "hand_started");
  if (room.turnIndex < 0) finishByRunout(room);
  else startTurnTimer(room);
}
function amountToCall(room, p) { return Math.max(0, room.currentBet - p.bet); }
function roundComplete(room) {
  const able = seatPlayers(room).filter(canStillAct);
  return able.every(p => room.acted.has(p.id) && p.bet === room.currentBet);
}
function dealNextStreet(room) {
  clearTurnTimer(room);
  if (room.status === "PREFLOP") {
    room.deck.pop();
    room.community.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
    room.status = "FLOP";
  } else if (room.status === "FLOP") {
    room.deck.pop(); room.community.push(room.deck.pop()); room.status = "TURN";
  } else if (room.status === "TURN") {
    room.deck.pop(); room.community.push(room.deck.pop()); room.status = "RIVER";
  } else {
    settleShowdown(room); return;
  }
  room.currentBet = 0; room.lastRaise = BIG_BLIND; room.acted = new Set();
  for (const p of seatPlayers(room)) p.bet = 0;
  const dealer = room.dealerIndex;
  room.turnIndex = nextIndex(room, dealer);
  sendRoom(room, "street_advanced");
  if (room.turnIndex < 0) finishByRunout(room);
  else if (roundComplete(room)) dealNextStreet(room);
  else startTurnTimer(room);
}
function finishByRunout(room) {
  while (room.community.length < 5) {
    if (room.community.length === 0) { room.deck.pop(); room.community.push(room.deck.pop(), room.deck.pop(), room.deck.pop()); }
    else { room.deck.pop(); room.community.push(room.deck.pop()); }
  }
  settleShowdown(room);
}
function distributePots(room) {
  const players = seatPlayers(room);
  const levels = [...new Set(players.map(p => p.committed).filter(v => v > 0))].sort((a,b)=>a-b);
  let previous = 0;
  const awards = {};
  for (const level of levels) {
    const contributors = players.filter(p => p.committed >= level);
    const layer = (level - previous) * contributors.length;
    const eligible = contributors.filter(p => !p.folded);
    if (eligible.length) {
      let winners;
      if (eligible.length === 1) winners = eligible;
      else {
        const scored = eligible.map(p => ({ p, score: bestOfSeven([...p.hand, ...room.community]) }));
        let best = scored[0].score;
        for (const x of scored) if (compareScore(x.score, best) > 0) best = x.score;
        winners = scored.filter(x => compareScore(x.score, best) === 0).map(x => x.p);
      }
      const share = Math.floor(layer / winners.length);
      let remainder = layer - share * winners.length;
      for (const w of winners) {
        const bonus = remainder > 0 ? 1 : 0; remainder -= bonus;
        w.chips += share + bonus;
        awards[w.id] = (awards[w.id] || 0) + share + bonus;
      }
    }
    previous = level;
  }
  return awards;
}
function settleShowdown(room) {
  clearTurnTimer(room);
  room.status = "SHOWDOWN";
  for (const p of seatPlayers(room)) p.revealed = !p.folded;
  const awards = distributePots(room);
  const winners = Object.entries(awards).filter(([,v])=>v>0).map(([id,amount])=>({
    playerId:id, name:room.players.get(id)?.name, amount
  }));
  room.lastResult = { winners, reason: "showdown" };
  for (const p of seatPlayers(room)) {
    if (!p.isBot && p.accountKey && accounts[p.accountKey]) {
      accounts[p.accountKey].chips = p.chips;
      accounts[p.accountKey].handsPlayed += 1;
      if (awards[p.id]) accounts[p.accountKey].handsWon += 1;
    }
  }
  saveAccounts();
  sendRoom(room, "hand_over");
  finishHand(room);
}
function finishByFold(room) {
  clearTurnTimer(room);
  const winner = activePlayers(room)[0];
  if (winner) {
    winner.chips += room.pot;
    room.lastResult = { winners: [{ playerId:winner.id, name:winner.name, amount:room.pot }], reason:"everyone_else_folded" };
    if (!winner.isBot && winner.accountKey && accounts[winner.accountKey]) {
      accounts[winner.accountKey].chips = winner.chips;
      accounts[winner.accountKey].handsPlayed += 1;
      accounts[winner.accountKey].handsWon += 1;
    }
  }
  saveAccounts();
  room.status = "END";
  sendRoom(room, "hand_over");
  finishHand(room);
}
function finishHand(room) {
  clearTurnTimer(room);
  room.turnIndex = -1;
  room.nextTimer = setTimeout(() => {
    for (const p of seatPlayers(room)) {
      p.bet = 0; p.committed = 0; p.hand = []; p.folded = false; p.revealed = false;
    }
    room.pot = 0; room.community = []; room.status = "LOBBY";
    room.dealerIndex = (room.dealerIndex + 1) % room.order.length;
    const liveHumans = seatPlayers(room).filter(p => !p.isBot && p.ws).length;
    if (liveHumans) beginHand(room);
  }, NEXT_HAND_SECONDS);
}
function applyAction(room, p, action, raiseTo, timedOut = false) {
  if (room.status === "SHOWDOWN" || room.status === "END" || room.turnIndex < 0 || room.order[room.turnIndex] !== p.id) return;
  clearTurnTimer(room);
  const owed = amountToCall(room, p);
  if (action === "fold") {
    p.folded = true;
  } else if (action === "check") {
    if (owed > 0) { if (!timedOut) { startTurnTimer(room); return; } p.folded = true; }
  } else if (action === "call") {
    const pay = Math.min(owed, p.chips);
    p.chips -= pay; p.bet += pay; p.committed += pay; room.pot += pay;
  } else if (action === "raise") {
    const target = Number(raiseTo);
    const minTarget = room.currentBet + room.lastRaise;
    if (!Number.isFinite(target) || target <= room.currentBet || target < minTarget || target > p.bet + p.chips) {
      if (!timedOut) { startTurnTimer(room); return; }
      p.folded = true;
    } else {
      const oldBet = room.currentBet;
      const pay = target - p.bet;
      p.chips -= pay; p.bet += pay; p.committed += pay; room.pot += pay;
      room.currentBet = p.bet;
      room.lastRaise = Math.max(BIG_BLIND, room.currentBet - oldBet);
      room.acted = new Set([p.id]);
    }
  }
  room.acted.add(p.id);
  for (const q of seatPlayers(room)) persistPlayer(q);
  if (activePlayers(room).length === 1) { finishByFold(room); return; }
  if (roundComplete(room)) {
    if (room.status === "RIVER") settleShowdown(room);
    else dealNextStreet(room);
    return;
  }
  room.turnIndex = nextIndex(room, room.turnIndex);
  if (room.turnIndex < 0) { finishByRunout(room); return; }
  sendRoom(room, "room_updated");
  startTurnTimer(room);
}
function botAct(room, p) {
  if (room.turnIndex < 0 || room.order[room.turnIndex] !== p.id) return;
  const owed = amountToCall(room, p);
  const strength = Math.random();
  if (owed === 0) {
    if (strength > 0.88 && p.chips > BIG_BLIND * 3) {
      const target = Math.min(p.chips + p.bet, room.currentBet + Math.max(room.lastRaise, BIG_BLIND) * 2);
      applyAction(room, p, "raise", target);
    } else applyAction(room, p, "check");
  } else if (owed >= p.chips || strength > 0.28) applyAction(room, p, "call");
  else applyAction(room, p, "fold");
}

wss.on("connection", ws => {
  clients.set(ws, {});
  ws.on("message", raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const { type, payload = {} } = msg;
    const client = clients.get(ws) || {};
    if (type === "login") {
      const name = String(payload.name || "Player").trim().slice(0,24);
      const pin = String(payload.pin || "");
      if (!/^\d{10}$/.test(pin)) return send(ws, "error", { message:"PIN must be exactly 10 digits." });
      const account = profileFor(pin, name);
      if (!account) return send(ws, "error", { message:"Could not verify this PIN." });
      account.name = name || account.name;
      saveAccounts();
      clients.set(ws, { accountKey: account.pinKey, accountId: account.id });
      return send(ws, "logged_in", {
        playerId: account.id, name: account.name, chips: account.chips,
        handsPlayed: account.handsPlayed, handsWon: account.handsWon
      });
    }
    if (type === "create_or_join") {
      if (!client.accountKey || !accounts[client.accountKey]) return send(ws, "error", { message:"Log in with your 10-digit PIN first." });
      const roomId = String(payload.roomId || "default").trim().slice(0,32) || "default";
      let room = rooms.get(roomId);
      if (!room) { room = makeRoom(roomId); rooms.set(roomId, room); }
      let existing = room.players.get(client.accountId);
      if (existing) {
        existing.ws = ws;
        existing.name = accounts[client.accountKey].name;
        clients.set(ws, { ...client, roomId, playerId: existing.id });
      } else {
        if (room.order.length >= MAX_SEATS) return send(ws, "error", { message:"This table is full. Try another room." });
        const account = accounts[client.accountKey];
        const player = {
          id: account.id, accountKey: client.accountKey, name: account.name, chips: account.chips,
          folded:false, hand:[], bet:0, committed:0, isBot:false, ws, revealed:false
        };
        room.players.set(player.id, player); room.order.push(player.id);
        clients.set(ws, { ...client, roomId, playerId: player.id });
      }
      send(ws, "joined", publicView(room, client.accountId));
      sendRoom(room);
      if (room.status === "LOBBY" && !room.lobbyTimer) scheduleLobby(room);
      return;
    }
    if (type === "action") {
      const c = clients.get(ws);
      const room = rooms.get(c?.roomId);
      const p = room?.players.get(c?.playerId);
      if (!room || !p || p.isBot || room.order[room.turnIndex] !== p.id) return;
      if (!["fold","check","call","raise"].includes(payload.action)) return;
      applyAction(room, p, payload.action, payload.raiseTo);
    }
  });
  ws.on("close", () => {
    const c = clients.get(ws);
    clients.delete(ws);
    if (!c?.roomId || !c?.playerId) return;
    const room = rooms.get(c.roomId);
    const p = room?.players.get(c.playerId);
    if (!p) return;
    p.ws = null;
    if (room.status === "LOBBY") {
      room.players.delete(p.id);
      room.order = room.order.filter(id => id !== p.id);
    }
    if (room && room.order.length === 0) {
      if (room.lobbyTimer) clearTimeout(room.lobbyTimer);
      rooms.delete(room.roomId);
    } else if (room) sendRoom(room);
  });
});
