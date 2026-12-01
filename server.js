// Bouche-Trou — serveur de jeu temps réel (Express + Socket.IO)
// Le serveur est le seul maître du jeu : salles, chrono, réponses, votes et scores.

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const PROMPTS = require('./prompts.json');

// ---------- Réglages ----------
const PORT = process.env.PORT || 3000;
const WRITE_MS = Number(process.env.WRITE_MS) || 60_000;         // temps pour écrire
const VOTE_MS = Number(process.env.VOTE_MS) || 20_000;         // temps pour voter
const RESULTS_MS = Number(process.env.RESULTS_MS) || 15_000;      // affichage des résultats avant la manche suivante
const MIN_PLAYERS = 3;
const MAX_PLAYERS = 10;
const MAX_NAME = 16;
const MAX_ANSWER = 80;            // caractères par trou
const ROUND_CHOICES = [3, 5, 10];
const MODES = ['trash', 'soft', 'mix'];
const POINTS_PER_VOTE = 100;
const UNANIMITY_BONUS = 200;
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
  if (mode === 'soft') return PROMPTS.soft.map((t) => ({ t, k: 's' }));
  if (mode === 'trash') return PROMPTS.trash.map((t) => ({ t, k: 't' }));
  return [...PROMPTS.trash.map((t) => ({ t, k: 't' })), ...PROMPTS.soft.map((t) => ({ t, k: 's' }))];
}

function pickPrompt(room) {
  let pool = promptPool(room.settings.mode).filter((p) => !room.used.has(p.k + p.t));
  if (pool.length === 0) {
    room.used.clear();
    pool = promptPool(room.settings.mode);
  }
  const choice = pool[crypto.randomInt(pool.length)];
  room.used.add(choice.k + choice.t);

  // {joueur} est remplacé par le pseudo d'un joueur au hasard
  const names = [...room.players.values()].filter((p) => p.connected).map((p) => p.name);
  let text = choice.t;
  while (text.includes('{joueur}')) {
    text = text.replace('{joueur}', names[crypto.randomInt(names.length)] || 'quelqu\'un');
  }
  const blanks = Math.max(1, (text.match(/___/g) || []).length);
  if (!text.includes('___')) text += ' ___';
  return { text, blanks };
}

const connectedPlayers = (room) => [...room.players.values()].filter((p) => p.connected);

function clearTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
}

function setPhaseTimer(room, ms, fn) {
  clearTimer(room);
  room.deadline = Date.now() + ms;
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

// ---------- Vue envoyée à chaque joueur ----------
function snapshot(room, playerId) {
  const now = Date.now();
  const isFinalRound = room.round === room.settings.rounds;
  const view = {
    code: room.code,
    me: playerId,
    hostId: room.hostId,
    state: room.state,
    settings: room.settings,
    round: room.round,
    isFinalRound,
    minPlayers: MIN_PLAYERS,
    maxAnswer: MAX_ANSWER,
    remaining: room.timer ? Math.max(0, room.deadline - now) : 0,
    phaseDuration: room.state === 'writing' ? WRITE_MS : room.state === 'voting' ? VOTE_MS : RESULTS_MS,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: p.connected,
      answered: room.answers.has(p.id),
      voted: room.votes.has(p.id),
    })),
    prompt: room.prompt,
  };

  if (room.state === 'writing') {
    view.myAnswer = room.answers.get(playerId) || null;
  }
  if (room.state === 'voting') {
    view.ballot = room.ballot.map((b) => ({ id: b.id, parts: b.parts, mine: b.authorId === playerId }));
    const myVote = room.votes.get(playerId);
    view.myVote = myVote || null;
  }
  if (room.state === 'results' || room.state === 'final') {
    view.results = room.results;
    view.lastPrompt = room.prompt;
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
  room.votes = new Map();
  room.ballot = [];
  room.results = [];
  room.state = 'writing';
  setPhaseTimer(room, WRITE_MS, endWriting);
  broadcast(room);
}

function endWriting(room) {
  if (room.state !== 'writing') return;
  room.ballot = shuffle(
    [...room.answers.entries()].map(([authorId, parts]) => ({ id: newId(), authorId, parts }))
  );
  if (room.ballot.length < 2) {
    // Pas assez de réponses pour voter : on passe directement aux résultats
    computeResults(room);
    return;
  }
  room.state = 'voting';
  setPhaseTimer(room, VOTE_MS, computeResults);
  broadcast(room);
}

function computeResults(room) {
  if (room.state !== 'voting' && room.state !== 'writing') return;
  const mult = room.round === room.settings.rounds ? 2 : 1;
  const results = room.ballot.map((b) => {
    const voterIds = [...room.votes.entries()].filter(([, ansId]) => ansId === b.id).map(([v]) => v);
    const votes = voterIds.length;
    // Unanimité : tous ceux qui ont voté (hors auteur, qui ne peut pas voter pour soi) ont choisi cette réponse
    const othersVotes = [...room.votes.keys()].filter((v) => v !== b.authorId).length;
    const unanimous = votes >= 2 && votes === othersVotes;
    const points = (votes * POINTS_PER_VOTE + (unanimous ? UNANIMITY_BONUS : 0)) * mult;
    const author = room.players.get(b.authorId);
    if (author) author.score += points;
    return {
      id: b.id,
      parts: b.parts,
      authorId: b.authorId,
      authorName: author ? author.name : '???',
      votes,
      voters: voterIds.map((v) => room.players.get(v)?.name).filter(Boolean),
      points,
      unanimous,
    };
  });
  results.sort((a, b) => b.votes - a.votes);
  room.results = results;
  room.state = 'results';
  setPhaseTimer(room, RESULTS_MS, nextRoundOrFinal);
  broadcast(room);
}

function nextRoundOrFinal(room) {
  if (room.state !== 'results') return;
  if (room.round >= room.settings.rounds) {
    clearTimer(room);
    room.state = 'final';
    broadcast(room);
  } else {
    startRound(room);
  }
}

function resetToLobby(room) {
  clearTimer(room);
  room.state = 'lobby';
  room.round = 0;
  room.prompt = null;
  room.answers = new Map();
  room.votes = new Map();
  room.ballot = [];
  room.results = [];
  for (const [id, p] of room.players) {
    if (!p.connected) room.players.delete(id);
    else p.score = 0;
  }
  ensureHost(room);
  broadcast(room);
}

// Fin anticipée quand tout le monde a répondu / voté
function checkEarlyEnd(room) {
  const online = connectedPlayers(room);
  if (online.length === 0) return;
  if (room.state === 'writing' && online.every((p) => room.answers.has(p.id))) {
    endWriting(room);
  } else if (room.state === 'voting') {
    // Ne compte que ceux qui ont au moins une réponse pour laquelle voter
    const canVote = online.filter((p) => room.ballot.some((b) => b.authorId !== p.id));
    if (canVote.every((p) => room.votes.has(p.id))) computeResults(room);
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
      votes: new Map(),
      ballot: [],
      results: [],
      deadline: 0,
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

    // Reconnexion d'un joueur existant
    const existing = id && room.players.get(id);
    if (existing) return attach(room, existing);

    name = cleanText(name, MAX_NAME);
    if (!name) return fail('Choisis un pseudo !');
    if (room.players.size >= MAX_PLAYERS) return fail(`La partie est pleine (${MAX_PLAYERS} joueurs max).`);
    const taken = [...room.players.values()].some((p) => p.name.toLowerCase() === name.toLowerCase());
    if (taken) return fail('Ce pseudo est déjà pris dans cette partie.');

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
    for (const p of c.room.players.values()) p.score = 0;
    c.room.round = 0;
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

  socket.on('vote', (answerId) => {
    const c = ctx();
    if (!c || c.room.state !== 'voting') return;
    const target = c.room.ballot.find((b) => b.id === answerId);
    if (!target) return;
    if (target.authorId === c.player.id) return fail('Pas le droit de voter pour toi-même, petit malin.');
    c.room.votes.set(c.player.id, answerId);
    broadcast(c.room);
    checkEarlyEnd(c.room);
  });

  socket.on('next', () => {
    const c = ctx();
    if (!c || !c.isHost || c.room.state !== 'results') return;
    nextRoundOrFinal(c.room);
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
