// Bouche-Trou — serveur de jeu temps réel (Express + Socket.IO)
// Le serveur est le seul maître du jeu : salles, chrono, réponses, votes et scores.
//
// Déroulement d'une manche :
//   writing  → tout le monde complète la phrase (60 s)
//   reveal   → les réponses défilent UNE PAR UNE, anonymes, et chacun vote 🔥 / 😐 / 💩 (7 s),
//              puis le décompte des votes s'affiche brièvement (toujours anonyme)
//   results  → classement de la manche avec les auteurs ; l'hôte lance la manche suivante
// Fin de partie : bestof (les meilleures phrases de la partie) → final (podium)

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const PROMPTS = require('./prompts.json');

// ---------- Réglages ----------
const PORT = process.env.PORT || 3000;
const WRITE_MS = Number(process.env.WRITE_MS) || 60_000;   // temps pour écrire
const VOTE_MS = Number(process.env.VOTE_MS) || 7_000;      // temps de vote par phrase
const TALLY_MS = Number(process.env.TALLY_MS) || 2_500;    // affichage du décompte d'une phrase
const BESTOF_MS = Number(process.env.BESTOF_MS) || 6_000;  // durée de chaque phrase du best-of
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 12;
const MAX_NAME = 16;
const MAX_ANSWER = 80;            // caractères par trou
const ROUND_CHOICES = [3, 5, 10];
const MODES = ['trash', 'soft', 'mix'];
const VOTE_KINDS = ['fire', 'meh', 'poop'];
const POINTS = { fire: 100, meh: 0, poop: -50 };
const BANGER_BONUS = 200;         // tout le monde a mis 🔥
const BESTOF_TOP = 5;
const LOBBY_GRACE_MS = 20_000;    // délai avant de retirer un joueur déconnecté du salon
const ROOM_IDLE_MS = 10 * 60_000; // suppression d'une salle vide

// ---------- Serveur HTTP ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.send('ok'));

const server = http.createServer(app);
const io = new Server(server);

/** @type {Map<string, any>} */
const rooms = new Map();

// ---------- Utilitaires ----------
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
function newCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('');
  } while (rooms.has(code));
  return code;
}
const newId = () => crypto.randomBytes(6).toString('hex');

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function promptPool(mode) {
  const t = PROMPTS.trash.map((x) => ({ t: x, k: 't' }));
  const s = PROMPTS.soft.map((x) => ({ t: x, k: 's' }));
  if (mode === 'soft') return s;
  if (mode === 'trash') return t;
  return [...t, ...s];
}

function pickPrompt(room) {
  let pool = promptPool(room.settings.mode).filter((p) => !room.used.has(p.k + p.t));
  if (pool.length === 0) {
    room.used.clear();
    pool = promptPool(room.settings.mode);
  }
  const choice = pool[crypto.randomInt(pool.length)];
  room.used.add(choice.k + choice.t);

  // {joueur} est remplacé par le pseudo d'un joueur au hasard (deux joueurs différents si possible)
  let names = shuffle(connectedPlayers(room).map((p) => p.name));
  let text = choice.t;
  while (text.includes('{joueur}')) {
    if (names.length === 0) names = shuffle(connectedPlayers(room).map((p) => p.name));
    const name = names.pop() || 'quelqu\'un';
    text = text.replace('{joueur}', name);
  }
  // élision : « de Alice » → « d'Alice », « que Alice » → « qu'Alice »
  for (const n of connectedPlayers(room).map((p) => p.name)) {
    if (!/^[aeiouyàâäéèêëîïôöùûü]/i.test(n)) continue;
    const safe = n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b(d|qu)e ${safe}`, 'gi'), (_m, p) => `${p}'${n}`);
  }
  if (!text.includes('___')) text += ' ___';
  const blanks = (text.match(/___/g) || []).length;
  return { text, blanks };
}

const connectedPlayers = (room) => [...room.players.values()].filter((p) => p.connected);

function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
  room.deadline = 0;
  room.phaseMs = 0;
}

function setPhaseTimer(room, ms, fn) {
  clearTimer(room);
  room.deadline = Date.now() + ms;
  room.phaseMs = ms;
  room.timer = setTimeout(() => {
    room.timer = null;
    fn(room);
  }, ms);
}

function ensureHost(room) {
  const host = room.players.get(room.hostId);
  if (host && host.connected) return;
  const next = connectedPlayers(room)[0];
  if (next) room.hostId = next.id;
}

function countVotes(entry) {
  const c = { fire: 0, meh: 0, poop: 0 };
  for (const k of entry.votes.values()) c[k] += 1;
  return c;
}

// ---------- Vue envoyée à chaque joueur ----------
function snapshot(room, playerId) {
  const view = {
    code: room.code,
    me: playerId,
    hostId: room.hostId,
    state: room.state,
    settings: room.settings,
    round: room.round,
    isFinalRound: room.round === room.settings.rounds,
    minPlayers: MIN_PLAYERS,
    maxAnswer: MAX_ANSWER,
    remaining: room.timer ? Math.max(0, room.deadline - Date.now()) : 0,
    phaseDuration: room.phaseMs || 1,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      // Pendant le défilé, on montre les scores d'avant la manche (sinon on devinerait les auteurs)
      score: p.score,
      connected: p.connected,
      answered: room.state === 'writing' ? room.answers.has(p.id) : undefined,
    })),
    prompt: room.prompt,
  };

  if (room.state === 'writing') {
    view.myAnswer = room.answers.get(playerId) || null;
  }

  if (room.state === 'reveal') {
    const e = room.ballot[room.revealIndex];
    const eligible = connectedPlayers(room).filter((p) => p.id !== e.authorId);
    view.reveal = {
      index: room.revealIndex,
      total: room.ballot.length,
      phase: room.revealPhase,
      parts: e.parts,
      mine: e.authorId === playerId,
      myVote: e.votes.get(playerId) || null,
      votedCount: eligible.filter((p) => e.votes.has(p.id)).length,
      eligibleCount: eligible.length,
      tally: room.revealPhase === 'tally' ? countVotes(e) : null,
    };
  }

  if (room.state === 'results') {
    view.results = room.results;
  }

  if (room.state === 'bestof') {
    view.bestof = {
      index: room.bestofIndex,
      total: room.bestof.length,
      item: room.bestof[room.bestofIndex],
    };
  }
  return view;
}

function broadcast(room) {
  room.lastActivity = Date.now();
  for (const p of room.players.values()) {
    if (p.socketId) io.to(p.socketId).emit('state', snapshot(room, p.id));
  }
}

// ---------- Déroulement d'une partie ----------
function startRound(room) {
  room.round += 1;
  room.prompt = pickPrompt(room);
  room.answers = new Map();
  room.ballot = [];
  room.results = [];
  room.state = 'writing';
  setPhaseTimer(room, WRITE_MS, endWriting);
  broadcast(room);
}

function endWriting(room) {
  if (room.state !== 'writing') return;
  room.ballot = shuffle(
    [...room.answers.entries()].map(([authorId, parts]) => ({ id: newId(), authorId, parts, votes: new Map() }))
  );
  if (room.ballot.length === 0) return finishRound(room);
  room.state = 'reveal';
  room.revealIndex = 0;
  startRevealVote(room);
}

function startRevealVote(room) {
  room.revealPhase = 'vote';
  setPhaseTimer(room, VOTE_MS, showTally);
  broadcast(room);
}

function showTally(room) {
  if (room.state !== 'reveal' || room.revealPhase !== 'vote') return;
  room.revealPhase = 'tally';
  setPhaseTimer(room, TALLY_MS, nextReveal);
  broadcast(room);
}

function nextReveal(room) {
  if (room.state !== 'reveal') return;
  if (room.revealIndex + 1 < room.ballot.length) {
    room.revealIndex += 1;
    startRevealVote(room);
  } else {
    finishRound(room);
  }
}

function finishRound(room) {
  clearTimer(room);
  const mult = room.round === room.settings.rounds ? 2 : 1;
  const results = room.ballot.map((e) => {
    const c = countVotes(e);
    const totalVotes = c.fire + c.meh + c.poop;
    const banger = c.fire >= 2 && c.fire === totalVotes;
    const points = (c.fire * POINTS.fire + c.meh * POINTS.meh + c.poop * POINTS.poop + (banger ? BANGER_BONUS : 0)) * mult;
    const author = room.players.get(e.authorId);
    if (author) author.score += points;
    return {
      id: e.id,
      round: room.round,
      promptText: room.prompt.text,
      parts: e.parts,
      authorId: e.authorId,
      authorName: author ? author.name : '???',
      ...c,
      points,
      banger,
    };
  });
  results.sort((a, b) => b.points - a.points || b.fire - a.fire);
  room.results = results;
  room.history.push(...results);
  room.state = 'results';
  broadcast(room);
}

// Les meilleurs moments de la partie : le flop d'abord, puis le top 5 du 5e au 1er
function buildBestOf(room) {
  const net = (r) => r.fire * POINTS.fire + r.poop * POINTS.poop;
  const ranked = room.history.filter((r) => r.fire > 0).sort((a, b) => net(b) - net(a) || b.fire - a.fire);
  // les « BANGER » sont toujours dedans, puis on complète jusqu'au top 5
  const bangers = ranked.filter((r) => r.banger);
  const top = [...bangers, ...ranked.filter((r) => !r.banger)].slice(0, Math.max(BESTOF_TOP, bangers.length));
  top.sort((a, b) => net(b) - net(a) || b.fire - a.fire);

  const items = [];
  const flop = room.history
    .filter((r) => r.poop > 0 && !top.includes(r))
    .sort((a, b) => net(a) - net(b) || b.poop - a.poop)[0];
  if (flop) items.push({ ...flop, kind: 'flop' });
  for (let i = top.length - 1; i >= 0; i--) items.push({ ...top[i], kind: 'top', rank: i + 1 });
  return items;
}

function startBestOf(room) {
  room.bestof = buildBestOf(room);
  if (room.bestof.length === 0) return goFinal(room);
  room.state = 'bestof';
  room.bestofIndex = 0;
  setPhaseTimer(room, BESTOF_MS, nextBestOf);
  broadcast(room);
}

function nextBestOf(room) {
  if (room.state !== 'bestof') return;
  if (room.bestofIndex + 1 < room.bestof.length) {
    room.bestofIndex += 1;
    setPhaseTimer(room, BESTOF_MS, nextBestOf);
    broadcast(room);
  } else {
    goFinal(room);
  }
}

function goFinal(room) {
  clearTimer(room);
  room.state = 'final';
  broadcast(room);
}

function resetToLobby(room) {
  clearTimer(room);
  room.state = 'lobby';
  room.round = 0;
  room.prompt = null;
  room.answers = new Map();
  room.ballot = [];
  room.results = [];
  room.history = [];
  room.bestof = [];
  for (const p of room.players.values()) p.score = 0;
  ensureHost(room);
  broadcast(room);
}

// Fin anticipée quand tout le monde a répondu / voté
function checkEarlyEnd(room) {
  const online = connectedPlayers(room);
  if (online.length === 0) return;
  if (room.state === 'writing' && online.every((p) => room.answers.has(p.id))) {
    endWriting(room);
  } else if (room.state === 'reveal' && room.revealPhase === 'vote') {
    const e = room.ballot[room.revealIndex];
    const eligible = online.filter((p) => p.id !== e.authorId);
    if (eligible.every((p) => e.votes.has(p.id))) showTally(room);
  }
}

// ---------- Connexions ----------
io.on('connection', (socket) => {
  const fail = (msg) => socket.emit('errorMsg', msg);

  function attach(room, player) {
    // si ce joueur était connecté sur un autre onglet, on le détache
    if (player.socketId && player.socketId !== socket.id) {
      io.sockets.sockets.get(player.socketId)?.disconnect(true);
    }
    player.socketId = socket.id;
    player.connected = true;
    if (player.removeTimer) clearTimeout(player.removeTimer);
    player.removeTimer = null;
    socket.data.code = room.code;
    socket.data.playerId = player.id;
    socket.join(room.code);
    ensureHost(room);
    broadcast(room);
  }

  socket.on('create', ({ name, playerId } = {}) => {
    name = cleanText(name, MAX_NAME);
    if (!name) return fail('Choisis un pseudo !');
    const id = cleanText(playerId, 40) || newId();
    const room = {
      code: newCode(),
      hostId: id,
      players: new Map(),
      settings: { rounds: 5, mode: 'trash' },
      state: 'lobby',
      round: 0,
      prompt: null,
      answers: new Map(),
      ballot: [],
      revealIndex: 0,
      revealPhase: 'vote',
      results: [],
      history: [],
      bestof: [],
      bestofIndex: 0,
      deadline: 0,
      phaseMs: 0,
      timer: null,
      used: new Set(),
      lastActivity: Date.now(),
    };
    rooms.set(room.code, room);
    const player = { id, name, score: 0, connected: true, socketId: null, removeTimer: null };
    room.players.set(id, player);
    attach(room, player);
  });

  socket.on('join', ({ code, name, playerId } = {}) => {
    code = cleanText(code, 8).toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail('Cette partie n\'existe pas (ou plus). Vérifie le code !');
    const id = cleanText(playerId, 40);

    // Reconnexion d'un joueur existant (même identifiant)
    const existing = id && room.players.get(id);
    if (existing) return attach(room, existing);

    name = cleanText(name, MAX_NAME);
    if (!name) return fail('Choisis un pseudo !');

    // Même pseudo qu'un joueur déconnecté : on lui rend sa place (nouvel onglet, téléphone qui a tout oublié…)
    const sameName = [...room.players.values()].find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (sameName) {
      if (!sameName.connected) return attach(room, sameName);
      return fail('Ce pseudo est déjà pris dans cette partie.');
    }
    if (room.players.size >= MAX_PLAYERS) return fail(`La partie est pleine (${MAX_PLAYERS} joueurs max).`);

    const player = { id: id || newId(), name, score: 0, connected: true, socketId: null, removeTimer: null };
    room.players.set(player.id, player);
    attach(room, player);
  });

  const ctx = () => {
    const room = rooms.get(socket.data.code);
    const player = room?.players.get(socket.data.playerId);
    if (!room || !player || player.socketId !== socket.id) return null;
    return { room, player, isHost: room.hostId === player.id };
  };

  socket.on('settings', (s = {}) => {
    const c = ctx();
    if (!c || !c.isHost || c.room.state !== 'lobby') return;
    if (ROUND_CHOICES.includes(s.rounds)) c.room.settings.rounds = s.rounds;
    if (MODES.includes(s.mode)) c.room.settings.mode = s.mode;
    broadcast(c.room);
  });

  socket.on('start', () => {
    const c = ctx();
    if (!c || !c.isHost || c.room.state !== 'lobby') return;
    if (connectedPlayers(c.room).length < MIN_PLAYERS) {
      return fail(`Il faut au moins ${MIN_PLAYERS} joueurs pour lancer la partie.`);
    }
    // on retire du salon ceux qui sont partis
    for (const [id, p] of c.room.players) if (!p.connected) c.room.players.delete(id);
    for (const p of c.room.players.values()) p.score = 0;
    c.room.round = 0;
    c.room.history = [];
    startRound(c.room);
  });

  socket.on('answer', (parts) => {
    const c = ctx();
    if (!c || c.room.state !== 'writing') return;
    if (!Array.isArray(parts)) return;
    const n = c.room.prompt.blanks;
    const clean = Array.from({ length: n }, (_, i) => cleanText(parts[i], MAX_ANSWER));
    if (clean.some((t) => !t)) return fail('Remplis tous les trous !');
    c.room.answers.set(c.player.id, clean);
    broadcast(c.room);
    checkEarlyEnd(c.room);
  });

  socket.on('vote', (kind) => {
    const c = ctx();
    if (!c || c.room.state !== 'reveal' || c.room.revealPhase !== 'vote') return;
    if (!VOTE_KINDS.includes(kind)) return;
    const e = c.room.ballot[c.room.revealIndex];
    if (e.authorId === c.player.id) return fail('Pas le droit de voter pour ta propre phrase, petit malin.');
    e.votes.set(c.player.id, kind);
    broadcast(c.room);
    checkEarlyEnd(c.room);
  });

  socket.on('next', () => {
    const c = ctx();
    if (!c || !c.isHost) return;
    if (c.room.state === 'results') {
      if (c.room.round >= c.room.settings.rounds) startBestOf(c.room);
      else startRound(c.room);
    } else if (c.room.state === 'bestof') {
      nextBestOf(c.room);
    }
  });

  socket.on('playAgain', () => {
    const c = ctx();
    if (!c || !c.isHost || c.room.state !== 'final') return;
    resetToLobby(c.room);
  });

  socket.on('leave', () => {
    const c = ctx();
    if (!c) return;
    c.room.players.delete(c.player.id);
    socket.leave(c.room.code);
    socket.data.code = null;
    ensureHost(c.room);
    broadcast(c.room);
    checkEarlyEnd(c.room);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.code);
    const player = room?.players.get(socket.data.playerId);
    if (!room || !player || player.socketId !== socket.id) return;
    player.connected = false;
    player.socketId = null;
    if (room.state === 'lobby') {
      // Dans le salon, on laisse un petit délai (rechargement de page) avant de retirer le joueur
      player.removeTimer = setTimeout(() => {
        if (!player.connected && room.state === 'lobby') {
          room.players.delete(player.id);
          ensureHost(room);
          broadcast(room);
        }
      }, LOBBY_GRACE_MS);
    }
    ensureHost(room);
    broadcast(room);
    checkEarlyEnd(room);
  });
});

// Nettoyage des salles abandonnées
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (connectedPlayers(room).length === 0 && now - room.lastActivity > ROOM_IDLE_MS) {
      clearTimer(room);
      rooms.delete(code);
    }
  }
}, 60_000).unref();

server.listen(PORT, () => {
  console.log(`Bouche-Trou tourne sur http://localhost:${PORT}`);
});
