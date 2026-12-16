import express from "express";
import cors from "cors";
import { WebSocketServer } from "ws";
import { nanoid } from "nanoid";

const PORT = process.env.PORT || 4000;

const app = express();
app.use(cors());
app.use(express.json());

app.get("/health", (req, res) => res.json({ ok: true }));

const server = app.listen(PORT, () => {
  console.log(`Server listening on http://localhost:${PORT}`);
});

const wss = new WebSocketServer({ server });

/**
 * In-memory demo storage (prototype).
 * For multi-instance scaling, you must use a shared datastore + job coordination.
 */
const rooms = new Map(); // roomId -> Room
const clients = new Map(); // ws -> { playerId, roomId }

const STARTING_CHIPS = 1000;
const SMALL_BLIND = 5;
const BIG_BLIND = 10;

const SUITS = ["h", "d", "c", "s"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"];
const RANK_VALUE = Object.fromEntries(RANKS.map((r, i) => [r, i + 2]));

function makeDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ r, s });
  return deck;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Minimal but working 7-card evaluator via 5-card combinations
function rank5(cards) {
  const values = cards.map((c) => RANK_VALUE[c.r]).sort((a, b) => b - a);
  const suits = cards.map((c) => c.s);

  const isFlush = suits.every((s) => s === suits[0]);

  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  const entries = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    return b[0] - a[0];
  });

  const isStraight = (() => {
    const set = new Set(values);
    const max = Math.max(...values);
    let ok = true;
    for (let k = 0; k < 5; k++) {
      if (!set.has(max - k)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
    return set.has(14) && set.has(2) && set.has(3) && set.has(4) && set.has(5);
  })();

  let straightHigh = null;
  if (isStraight) {
    const vset = new Set(values);
    if (vset.has(14) && vset.has(5) && vset.has(4) && vset.has(3) && vset.has(2)) {
      straightHigh = 5; // wheel
    } else {
      straightHigh = Math.max(...values);
    }
  }

  // Category codes:
  // 8 straight flush
  // 7 four of a kind
  // 6 full house
  // 5 flush
  // 4 straight
  // 3 trips
  // 2 two pair
  // 1 pair
  // 0 high card
  if (isStraight && isFlush) return [8, straightHigh];

  if (entries[0][1] === 4) {
    const four = entries[0][0];
    const kicker = entries.find((e) => e[1] === 1)[0];
    return [7, four, kicker];
  }

  if (entries[0][1] === 3 && entries[1][1] === 2) {
    return [6, entries[0][0], entries[1][0]];
  }

  if (isFlush) return [5, ...values];

  if (isStraight) return [4, straightHigh];

  if (entries[0][1] === 3) {
    const trips = entries[0][0];
    const kickers = entries
      .filter((e) => e[1] === 1)
      .map((e) => e[0])
      .sort((a, b) => b - a);
    return [3, trips, ...kickers];
  }

  if (entries[0][1] === 2 && entries[1][1] === 2) {
    const highPair = Math.max(entries[0][0], entries[1][0]);
    const lowPair = Math.min(entries[0][0], entries[1][0]);
    const kicker = entries.find((e) => e[1] === 1)[0];
    return [2, highPair, lowPair, kicker];
  }

  if (entries[0][1] === 2) {
    const pair = entries[0][0];
    const kickers = entries
      .filter((e) => e[1] === 1)
      .map((e) => e[0])
      .sort((a, b) => b - a);
    return [1, pair, ...kickers];
  }

  return [0, ...values];
}

function bestOf7(seven) {
  // 7 choose 5 = 21 combos
  let best = null;
  for (let a = 0; a < 7; a++) {
    for (let b = a + 1; b < 7; b++) {
      for (let c = b + 1; c < 7; c++) {
        for (let d = c + 1; d < 7; d++) {
          for (let e = d + 1; e < 7; e++) {
            const score = rank5([seven[a], seven[b], seven[c], seven[d], seven[e]]);
            if (!best || compareScore(score, best) > 0) best = score;
          }
        }
      }
    }
  }
  return best;
}

function compareScore(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    if (ai !== bi) return ai - bi;
  }
  return 0;
}

function makeRoom({ roomId, maxPlayers = 6 }) {
  return {
    roomId,
    maxPlayers,
    players: new Map(), // playerId -> { ws, name, chips, folded, hand, bet }
    playerOrder: [], // seating order
    status: "LOBBY",
    deck: [],
    community: [],
    pot: 0,
    handNo: 0,
    dealerIndex: 0,
    currentBet: 0,
    turnIndex: 0,
    lastAction: null
  };
}

function broadcast(room, type, payload) {
  const msg = JSON.stringify({ type, payload });
  for (const pid of room.players.keys()) {
    const ws = room.players.get(pid).ws;
    if (ws && ws.readyState === 1) ws.send(msg);
  }
}

function getNextActiveIndex(room, fromIndex) {
  const n = room.playerOrder.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIndex + step) % n;
    const pid = room.playerOrder[idx];
    const p = room.players.get(pid);
    if (p && p.chips > 0 && !p.folded) return idx;
  }
  return null;
}

function activePlayersCount(room) {
  let c = 0;
  for (const pid of room.playerOrder) {
    const p = room.players.get(pid);
    if (p && !p.folded) c++;
  }
  return c;
}

function everyoneActed(room) {
  for (const pid of room.playerOrder) {
    const p = room.players.get(pid);
    if (!p || p.folded) continue;
    if (p.chips === 0) continue; // all-in
    if (p.bet !== room.currentBet) return false;
  }
  return true;
}

function publicView(room) {
  const players = room.playerOrder.map((pid, seat) => {
    const p = room.players.get(pid);
    return {
      playerId: pid,
      name: p.name,
      chips: p.chips,
      bet: p.bet,
      seat,
      folded: p.folded
    };
  });

  return {
    roomId: room.roomId,
    status: room.status,
    handNo: room.handNo,
    pot: room.pot,
    community: room.community.map((c) => ({ ...c })),
    currentBet: room.currentBet,
    dealerIndex: room.dealerIndex,
    players
  };
}

function turnView(room) {
  const pid = room.playerOrder[room.turnIndex];
  const p = room.players.get(pid);
  return { ...publicView(room), actingPlayerId: pid, actingName: p?.name };
}

async function beginHand(room) {
  room.status = "PREFLOP";
  room.handNo += 1;
  room.deck = shuffle(makeDeck());
  room.community = [];
  room.pot = 0;
  room.currentBet = 0;
  room.lastAction = null;

  for (const pid of room.playerOrder) {
    const p = room.players.get(pid);
    p.folded = false;
    p.bet = 0;
    p.hand = [room.deck.pop(), room.deck.pop()];
  }

  const n = room.playerOrder.length;
  const sbIndex = (room.dealerIndex + 1) % n;
  const bbIndex = (room.dealerIndex + 2) % n;

  const sbId = room.playerOrder[sbIndex];
  const bbId = room.playerOrder[bbIndex];

  const sbPlayer = room.players.get(sbId);
  const bbPlayer = room.players.get(bbId);

  const sbAmt = Math.min(SMALL_BLIND, sbPlayer.chips);
  sbPlayer.chips -= sbAmt;
  sbPlayer.bet += sbAmt;
  room.pot += sbAmt;

  const bbAmt = Math.min(BIG_BLIND, bbPlayer.chips);
  bbPlayer.chips -= bbAmt;
  bbPlayer.bet += bbAmt;
  room.pot += bbAmt;

  room.currentBet = bbAmt;
  room.turnIndex = getNextActiveIndex(room, bbIndex);

  broadcast(room, "hand_started", publicView(room));
  if (room.turnIndex !== null) broadcast(room, "your_turn", turnView(room));
}

function revealIfNeeded(room) {
  const active = room.playerOrder.filter((pid) => !room.players.get(pid).folded);
  if (active.length === 1) {
    const winnerId = active[0];
    room.status = "END";
    room.players.get(winnerId).chips += room.pot;
    broadcast(room, "hand_over", {
      ...publicView(room),
      result: { winnerId, reason: "all_others_folded" }
    });
    room.dealerIndex = (room.dealerIndex + 1) % room.playerOrder.length;
  }
}

async function advanceStreet(room) {
  const nextStatus =
    room.status === "PREFLOP"
      ? "FLOP"
      : room.status === "FLOP"
      ? "TURN"
      : room.status === "TURN"
      ? "RIVER"
      : null;

  if (!nextStatus) return;

  room.status = nextStatus;

  if (room.status === "FLOP") {
    room.community.push(room.deck.pop(), room.deck.pop(), room.deck.pop());
  } else if (room.status === "TURN") {
    room.community.push(room.deck.pop());
  } else if (room.status === "RIVER") {
    room.community.push(room.deck.pop());
  }

  room.currentBet = 0;
  for (const pid of room.playerOrder) room.players.get(pid).bet = 0;

  room.turnIndex = getNextActiveIndex(room, room.dealerIndex);
  broadcast(room, "street_advanced", publicView(room));
  if (room.turnIndex !== null) broadcast(room, "your_turn", turnView(room));
}

async function doShowdown(room) {
  room.status = "SHOWDOWN";
  const community = room.community;

  const active = room.playerOrder.filter((pid) => !room.players.get(pid).folded);

  let bestPid = null;
  let bestScore = null;

  for (const pid of active) {
    const p = room.players.get(pid);
    const seven = [...p.hand, ...community];
    const score = bestOf7(seven);
    if (!bestScore || compareScore(score, bestScore) > 0) {
      bestScore = score;
      bestPid = pid;
    }
  }

  room.players.get(bestPid).chips += room.pot;

  broadcast(room, "hand_over", {
    ...publicView(room),
    result: { winnerId: bestPid, reason: "showdown" }
  });

  room.dealerIndex = (room.dealerIndex + 1) % room.playerOrder.length;
  room.status = "LOBBY";
}

function amountToCall(room, pid) {
  const p = room.players.get(pid);
  const diff = room.currentBet - p.bet;
  return Math.max(0, diff);
}

function canAct(room, pid) {
  const actingId = room.playerOrder[room.turnIndex];
  return pid === actingId;
}

wss.on("connection", (ws) => {
  ws.on("message", async (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    const { type, payload } = msg || {};
    const c = clients.get(ws) || {};
    const playerId = c.playerId;
    const roomId = c.roomId;

    if (type === "create_or_join") {
      const name = String(payload?.name || "Player");
      const roomIdReq = String(payload?.roomId || "default");
      const maxPlayers = payload?.maxPlayers ? Number(payload.maxPlayers) : 6;

      let room = rooms.get(roomIdReq);
      if (!room) {
        room = makeRoom({ roomId: roomIdReq, maxPlayers });
        rooms.set(roomIdReq, room);
      }

      if (room.players.size >= room.maxPlayers) {
        ws.send(JSON.stringify({ type: "error", payload: { message: "Room is full" } }));
        return;
      }

      const id = nanoid(8);
      clients.set(ws, { playerId: id, roomId: roomIdReq });

      room.players.set(id, {
        ws,
        name,
        chips: STARTING_CHIPS,
        folded: false,
        hand: [],
        bet: 0
      });
      room.playerOrder.push(id);

      ws.send(
        JSON.stringify({
          type: "joined",
          payload: {
            playerId: id,
            yourChips: STARTING_CHIPS,
            state: publicView(room)
          }
        })
      );

      broadcast(room, "room_updated", publicView(room));

      if (room.status === "LOBBY" && room.players.size >= 2) {
        await beginHand(room);
      }

      return;
    }

    if (type === "action") {
      if (!roomId || !playerId) return;

      const room = rooms.get(roomId);
      if (!room) return;
      if (!canAct(room, playerId)) return;
      if (!["PREFLOP", "FLOP", "TURN", "RIVER"].includes(room.status)) return;

      const p = room.players.get(playerId);
      if (!p) return;

      const action = payload?.action;

      if (action === "fold") {
        p.folded = true;
        room.lastAction = { type: "fold", at: Date.now() };
        broadcast(room, "room_updated", publicView(room));
        revealIfNeeded(room);
      } else if (action === "check") {
        if (room.currentBet !== p.bet) return;
        room.lastAction = { type: "check", at: Date.now() };
      } else if (action === "call") {
        const toCall = amountToCall(room, playerId);
        const pay = Math.min(toCall, p.chips);
        p.chips -= pay;
        p.bet += pay;
        room.pot += pay;
        room.lastAction = { type: "call", amount: pay, at: Date.now() };
      } else if (action === "raise") {
        const target = Number(payload?.raiseTo);
        if (!Number.isFinite(target)) return;

        const minRaiseTo = room.currentBet + BIG_BLIND;
        if (target < minRaiseTo) return;

        const toAdd = target - p.bet;
        const pay = Math.min(toAdd, p.chips);

        p.chips -= pay;
        p.bet += pay;
        room.pot += pay;

        room.currentBet = Math.max(room.currentBet, p.bet);
        room.lastAction = { type: "raise", amount: pay, to: room.currentBet, at: Date.now() };
      } else {
        return;
      }

      broadcast(room, "room_updated", publicView(room));

      revealIfNeeded(room);
      if (room.status === "END") return;

      if (activePlayersCount(room) > 1 && everyoneActed(room)) {
        if (room.status === "RIVER") {
          await doShowdown(room);
        } else {
          await advanceStreet(room);
        }
        return;
      }

      const currIdx = room.turnIndex;
      const nextIdx = getNextActiveIndex(room, currIdx);
      if (nextIdx !== null) {
        room.turnIndex = nextIdx;
        broadcast(room, "your_turn", turnView(room));
      }
    }
  });

  ws.on("close", () => {
    const c = clients.get(ws);
    if (!c?.roomId || !c?.playerId) return;

    const room = rooms.get(c.roomId);
    if (!room) return;

    room.players.delete(c.playerId);
    room.playerOrder = room.playerOrder.filter((id) => id !== c.playerId);

    broadcast(room, "room_updated", publicView(room));
    if (room.players.size === 0) rooms.delete(c.roomId);
  });
});