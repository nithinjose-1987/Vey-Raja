'use strict';

const express       = require('express');
const http          = require('http');
const { Server }    = require('socket.io');
const path          = require('path');
const bcrypt        = require('bcryptjs');
const session       = require('express-session');
const { DatabaseSync } = require('node:sqlite');
const fs            = require('fs');
const crypto        = require('crypto');

// ── Constants ─────────────────────────────────────────────────
const MIN_BET        = 20;
const MAX_BET        = 100;
const STARTING       = 100;          // player balance per set
const COORD_STARTING = 10000;        // coordinator balance for the tournament
const SETS_PER_ROUND = 5;
const DB_TTL_DAYS    = 120;
const SET_SCORES     = [100, 75, 50, 25, 10]; // tournament pts for rank 1–5

const ANIMALS = [
  { id:1, name:'Peacock',  ml:'മയിൽ',    emoji:'🦚' },
  { id:2, name:'Tiger',    ml:'കടുവ',    emoji:'🐯' },
  { id:3, name:'Elephant', ml:'ആന',      emoji:'🐘' },
  { id:4, name:'Lion',     ml:'സിംഹം',  emoji:'🦁' },
  { id:5, name:'Camel',    ml:'ഒട്ടകം', emoji:'🐪' },
  { id:6, name:'Cow',      ml:'പശു',     emoji:'🐄' },
];

// ── Database ──────────────────────────────────────────────────
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'game.db'));
db.exec('PRAGMA journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS admins (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at    INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS tournaments (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    code          TEXT UNIQUE NOT NULL,
    admin_id      INTEGER REFERENCES admins(id),
    coord_name    TEXT,
    coord_pw_hash TEXT,
    status        TEXT DEFAULT 'active',
    state_json    TEXT DEFAULT '{}',
    created_at    INTEGER DEFAULT (strftime('%s','now')),
    updated_at    INTEGER DEFAULT (strftime('%s','now')),
    expires_at    INTEGER
  );

  CREATE TABLE IF NOT EXISTS tournament_players (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT REFERENCES tournaments(id),
    player_name   TEXT NOT NULL,
    total_points  INTEGER DEFAULT 0,
    rounds_played INTEGER DEFAULT 0,
    sets_played   INTEGER DEFAULT 0,
    sets_won      INTEGER DEFAULT 0,
    joined_at     INTEGER DEFAULT (strftime('%s','now')),
    UNIQUE(tournament_id, player_name)
  );

  CREATE TABLE IF NOT EXISTS set_results (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT REFERENCES tournaments(id),
    round_number  INTEGER,
    set_number    INTEGER,
    results_json  TEXT,
    completed_at  INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS dice_rolls (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tournament_id TEXT REFERENCES tournaments(id),
    round_number  INTEGER,
    set_number    INTEGER,
    result        INTEGER,
    rolled_at     INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);

// ── Safe migrations ───────────────────────────────────────────
for (const col of [
  'ALTER TABLE tournament_players ADD COLUMN bets_placed INTEGER DEFAULT 0',
  'ALTER TABLE tournament_players ADD COLUMN bets_won    INTEGER DEFAULT 0',
]) {
  try { db.exec(col); } catch { /* column already exists */ }
}

// Purge expired data
db.exec(`
  DELETE FROM set_results WHERE completed_at < strftime('%s','now') - ${DB_TTL_DAYS * 86400};
  DELETE FROM tournament_players WHERE tournament_id IN (
    SELECT id FROM tournaments WHERE expires_at < strftime('%s','now')
  );
  DELETE FROM tournaments WHERE expires_at < strftime('%s','now');
`);

// Seed default admin if none exists
{
  const n = db.prepare('SELECT COUNT(*) AS n FROM admins').get().n;
  if (n === 0) {
    const pwd = process.env.ADMIN_PASSWORD || 'admin123';
    db.prepare('INSERT INTO admins (username, password_hash) VALUES (?,?)').run('admin', bcrypt.hashSync(pwd, 10));
    console.log(`Default admin created → username: admin  password: ${pwd}`);
  }
}

// ── Express + Socket.io ───────────────────────────────────────
const app        = express();
const httpServer = http.createServer(app);
const io         = new Server(httpServer, {
  pingTimeout:  60000,   // wait 60s for a pong before declaring disconnect
  pingInterval: 25000,   // send a ping every 25s
  upgradeTimeout: 30000,
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret:            process.env.SESSION_SECRET || 'abg-v2-secret',
  resave:            false,
  saveUninitialized: false,
  cookie:            { maxAge: 8 * 3600 * 1000 }
}));
app.use(express.static(path.join(__dirname, 'public')));

// ── In-memory game rooms ──────────────────────────────────────
const rooms = {};   // code → game-state object

// ── Bet config (stored in settings table) ────────────────────
function getBetConfig() {
  const rows = db.prepare("SELECT key, value FROM settings WHERE key IN ('bet_min','bet_max','bet_step','starting_balance')").all();
  const map  = Object.fromEntries(rows.map(r => [r.key, parseInt(r.value)]));
  return {
    min:             map.bet_min          || MIN_BET,
    max:             map.bet_max          || MAX_BET,
    step:            map.bet_step         || 20,
    startingBalance: map.starting_balance || STARTING,
  };
}

// ── DB helpers ────────────────────────────────────────────────
function genCode() {
  let code;
  do {
    // 6-digit numeric code, e.g. 483920
    code = String(Math.floor(100000 + Math.random() * 900000));
  } while (db.prepare('SELECT 1 FROM tournaments WHERE code=?').get(code));
  return code;
}

function getLB(tournamentId) {
  // Avg pts/set = total_points / sets_played
  // Simple, transparent metric: how many tournament points does the player
  // earn on average each set? More sets played stabilises the average naturally.
  return db.prepare(`
    SELECT player_name, rounds_played, sets_played, sets_won,
           bets_placed, bets_won, total_points,
      CASE WHEN sets_played = 0 THEN 0.0
           ELSE ROUND(CAST(total_points AS REAL) / sets_played, 1)
      END AS avg_per_set
    FROM tournament_players
    WHERE tournament_id = ?
    ORDER BY avg_per_set DESC, total_points DESC, sets_played DESC
  `).all(tournamentId);
}

function saveState(code) {
  const g = rooms[code];
  if (!g) return;
  const blob = JSON.stringify({
    ...g,
    coordSocketId:        null,
    currentRoundPlayers:  [...(g.currentRoundPlayers || [])]
  });
  db.prepare(`UPDATE tournaments SET state_json=?, updated_at=strftime('%s','now') WHERE id=?`)
    .run(blob, g.tournamentId);
}

// ── Game state factory ────────────────────────────────────────
function makeGame(row) {
  return {
    tournamentId:        row.id,
    code:                row.code,
    name:                row.name,
    coordName:           row.coord_name,
    coordSocketId:       null,
    coordBalance:        COORD_STARTING,
    round:               1,
    set:                 1,
    phase:               'betting',   // betting | result | set_end | round_end | ended
    tournamentStatus:    row.status || 'active',
    bonusAnimal:         null,
    lastRoll:            null,
    bets:                [],
    players:             {},
    spectators:          [],
    roundLog:            [],
    rollHistory:         [],
    setLog:              [],
    currentRoundPlayers: new Set(),
    setEndResults:       null,
    roundEndResults:     null,
  };
}

function restoreGame(row) {
  try {
    const s = JSON.parse(row.state_json || '{}');
    if (!s.tournamentId) return makeGame(row);
    s.coordSocketId       = null;
    s.currentRoundPlayers = new Set(Array.isArray(s.currentRoundPlayers) ? s.currentRoundPlayers : []);
    // Always reload roll history from the dice_rolls table so it survives redeploys
    const rolls = db.prepare('SELECT result FROM dice_rolls WHERE tournament_id=? ORDER BY id ASC').all(row.id);
    s.rollHistory = rolls.map(r => r.result);
    return s;
  } catch {
    return makeGame(row);
  }
}

function serialize(g) {
  return {
    tournamentId:    g.tournamentId,
    code:            g.code,
    name:            g.name,
    coordName:       g.coordName,
    coordBalance:    g.coordBalance,
    coordOnline:     !!g.coordSocketId,
    round:           g.round,
    set:             g.set,
    setsPerRound:    SETS_PER_ROUND,
    phase:           g.phase,
    bonusAnimal:     g.bonusAnimal,
    lastRoll:        g.lastRoll,
    bets:            g.bets,
    players:         g.players,
    spectators:      g.spectators || [],
    roundLog:        (g.roundLog  || []).slice(0, 15),
    rollHistory:     g.rollHistory || [],
    setLog:          g.setLog || [],
    setEndResults:   g.setEndResults   || null,
    roundEndResults: g.roundEndResults || null,
    leaderboard:      getLB(g.tournamentId),
    betConfig:        getBetConfig(),
    tournamentStatus: g.tournamentStatus || 'active',
    starting:         STARTING,
    coordStarting:    COORD_STARTING,
  };
}

function findGame(socket) {
  for (const r of socket.rooms) {
    if (r !== socket.id && rooms[r]) return rooms[r];
  }
  return null;
}

// ── Set scoring ───────────────────────────────────────────────
function rankSet(g) {
  return Object.entries(g.players)
    .map(([name, p]) => ({ name, balance: p.balance, active: p.active }))
    .sort((a, b) => b.balance - a.balance)
    .map((p, i) => {
      const eliminated = p.balance < MIN_BET;
      const pts = eliminated ? 0 : (SET_SCORES[i] !== undefined ? SET_SCORES[i] : 0);
      return { playerName: p.name, finalBalance: p.balance, rank: i + 1, scorePoints: pts, eliminated };
    });
}

function applySet(g, results) {
  db.prepare('INSERT INTO set_results (tournament_id,round_number,set_number,results_json) VALUES (?,?,?,?)')
    .run(g.tournamentId, g.round, g.set, JSON.stringify(results));

  for (const r of results) {
    const p              = g.players[r.playerName] || {};
    const betsPlaced     = p.betsPlacedThisSet || 0;
    const betsWon        = p.betsWonThisSet    || 0;
    const hadWinningBet  = betsWon > 0 ? 1 : 0;

    db.prepare(`
      INSERT INTO tournament_players (tournament_id, player_name, sets_played, sets_won, bets_placed, bets_won)
      VALUES (?,?,1,?,?,?)
      ON CONFLICT(tournament_id, player_name) DO UPDATE SET
        sets_played  = sets_played  + 1,
        sets_won     = sets_won     + excluded.sets_won,
        bets_placed  = bets_placed  + excluded.bets_placed,
        bets_won     = bets_won     + excluded.bets_won
    `).run(g.tournamentId, r.playerName, hadWinningBet, betsPlaced, betsWon);

    // Reset per-set bet counters
    if (g.players[r.playerName]) {
      g.players[r.playerName].betsPlacedThisSet = 0;
      g.players[r.playerName].betsWonThisSet    = 0;
    }
    g.currentRoundPlayers.add(r.playerName);
  }
}

// ── Load active tournaments on boot ──────────────────────────
{
  const rows = db.prepare(
    "SELECT * FROM tournaments WHERE status='active' AND expires_at > strftime('%s','now')"
  ).all();
  for (const row of rows) rooms[row.code] = restoreGame(row);
  console.log(`Loaded ${rows.length} tournament(s) into memory`);
}

// ── Admin REST API ────────────────────────────────────────────
function adminOnly(req, res, next) {
  if (!req.session.adminId) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

app.post('/api/admin/login', (req, res) => {
  const { username, password } = req.body;
  const row = db.prepare('SELECT * FROM admins WHERE username=?').get(username);
  if (!row || !bcrypt.compareSync(password || '', row.password_hash))
    return res.json({ success: false, error: 'Invalid credentials' });
  req.session.adminId       = row.id;
  req.session.adminUsername = row.username;
  res.json({ success: true, username: row.username });
});

app.post('/api/admin/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

app.get('/api/admin/me', (req, res) => {
  if (!req.session.adminId) return res.json({ loggedIn: false });
  res.json({ loggedIn: true, username: req.session.adminUsername });
});

app.get('/api/admin/tournaments', adminOnly, (req, res) => {
  const rows = db.prepare(
    'SELECT id,name,code,coord_name,status,created_at FROM tournaments WHERE admin_id=? ORDER BY created_at DESC'
  ).all(req.session.adminId);
  res.json({ tournaments: rows });
});

app.post('/api/admin/tournaments', adminOnly, (req, res) => {
  const { name, coordName, coordPassword } = req.body;
  if (!name?.trim() || !coordName?.trim() || !coordPassword?.trim())
    return res.json({ success: false, error: 'All fields are required' });

  const id        = crypto.randomUUID();
  const code      = genCode();
  const expiresAt = Math.floor(Date.now() / 1000) + DB_TTL_DAYS * 86400;

  db.prepare(`
    INSERT INTO tournaments (id,name,code,admin_id,coord_name,coord_pw_hash,expires_at)
    VALUES (?,?,?,?,?,?,?)
  `).run(id, name.trim(), code, req.session.adminId, coordName.trim(), bcrypt.hashSync(coordPassword, 10), expiresAt);

  const row   = db.prepare('SELECT * FROM tournaments WHERE id=?').get(id);
  rooms[code] = makeGame(row);
  saveState(code);

  res.json({ success: true, id, code, name: name.trim(), coordName: coordName.trim() });
});

// ── Socket.io ─────────────────────────────────────────────────
io.on('connection', socket => {

  // ── Coordinator joins / rejoins ──
  socket.on('coordinator_join', ({ code, coordPassword } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const upper = (code || '').toUpperCase().trim();
    const row   = db.prepare('SELECT * FROM tournaments WHERE code=?').get(upper);
    if (!row)                                              return cb({ success: false, error: 'Tournament not found' });
    if (!bcrypt.compareSync(coordPassword || '', row.coord_pw_hash))
                                                           return cb({ success: false, error: 'Wrong coordinator password' });

    if (!rooms[upper]) rooms[upper] = restoreGame(row);
    const g          = rooms[upper];
    g.coordSocketId  = socket.id;
    socket.data.isCoord = true;
    socket.data.code    = upper;
    socket.join(upper);

    cb({ success: true, game: serialize(g) });
    io.to(upper).emit('game_update', serialize(g));
    saveState(upper);
  });

  // ── Player joins ──
  socket.on('join_tournament', ({ code, name } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const upper = (code || '').toUpperCase().trim();
    const g     = rooms[upper];
    if (!g)          return cb({ success: false, error: 'Tournament not found' });
    if (!name?.trim()) return cb({ success: false, error: 'Name required' });

    let n = name.trim();
    const lc = n.toLowerCase();

    // Case-insensitive lookup — find if this name is already in the game
    const existingPlayerName = Object.keys(g.players).find(p => p.toLowerCase() === lc);

    if (!existingPlayerName) {
      // Brand-new player — check for name conflicts with spectators
      if ((g.spectators || []).some(s => s.toLowerCase() === lc))
        return cb({ success: false, error: 'That name is already taken by a spectator. Choose a different name.' });
    } else {
      // Name is already taken — only allow if the previous socket is gone (genuine reconnect)
      const prevSocketId = g.players[existingPlayerName].socketId;
      const prevSocketStillConnected = prevSocketId && io.sockets.sockets.has(prevSocketId);
      if (prevSocketStillConnected) {
        return cb({ success: false, error: 'A player with that name is already in the game. Choose a different name.' });
      }
      // Genuine reconnect — normalise to the stored casing
      n = existingPlayerName;
    }

    socket.data.playerName = n;
    socket.data.code       = upper;
    socket.join(upper);

    if (!g.players[n]) g.players[n] = { balance: getBetConfig().startingBalance, active: true };
    // Track the socket so we can detect genuine reconnects vs hijack attempts
    g.players[n].socketId = socket.id;
    db.prepare('INSERT OR IGNORE INTO tournament_players (tournament_id,player_name) VALUES (?,?)').run(g.tournamentId, n);

    const betPlaced = g.bets.some(b => b.player === n);
    cb({ success: true, game: serialize(g), betPlaced });
    io.to(upper).emit('game_update', serialize(g));
    saveState(upper);
  });

  // ── Spectator joins ──
  socket.on('join_spectator', ({ code, name } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const upper = (code || '').toUpperCase().trim();
    const g     = rooms[upper];
    if (!g)           return cb({ success: false, error: 'Tournament not found' });
    if (!name?.trim()) return cb({ success: false, error: 'Name required' });

    const n  = name.trim();
    const lc = n.toLowerCase();

    // Duplicate name check
    if (!((g.spectators || []).includes(n))) {
      if (Object.keys(g.players).some(p => p.toLowerCase() === lc))
        return cb({ success: false, error: 'A player with that name already exists. Choose a different name.' });
      if ((g.spectators || []).some(s => s.toLowerCase() === lc))
        return cb({ success: false, error: 'That name is already taken. Choose a different name.' });
    }

    socket.data.isSpectator = true;
    socket.data.code        = upper;
    socket.join(upper);

    if (!g.spectators) g.spectators = [];
    if (!g.spectators.includes(n)) g.spectators.push(n);

    cb({ success: true, game: serialize(g) });
  });

  // ── Set bonus animal ──
  socket.on('set_bonus', ({ animalId } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (g.phase !== 'betting')               return cb({ success: false, error: 'Betting phase only' });

    g.bonusAnimal = g.bonusAnimal === animalId ? null : animalId;
    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
  });

  // ── Place bet ──
  socket.on('place_bet', ({ animalId, amount } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g) return cb({ success: false, error: 'Not in a room' });
    const n = socket.data.playerName;
    if (!n) return cb({ success: false, error: 'Not a player' });
    const p = g.players[n];
    if (g.tournamentStatus === 'ended') return cb({ success: false, error: 'Tournament has ended' });
    if (!p?.active)              return cb({ success: false, error: 'Not active in game' });
    if (g.phase !== 'betting')   return cb({ success: false, error: 'Not in betting phase' });
    if (g.bets.find(b => b.player === n)) return cb({ success: false, error: 'Already placed a bet this roll' });

    const cfg = getBetConfig();
    const amt = parseInt(amount);
    if (isNaN(amt) || amt < cfg.min || amt > Math.min(cfg.max, p.balance))
      return cb({ success: false, error: 'Invalid bet amount' });

    g.bets.push({ player: n, aid: animalId, amount: amt });
    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── Roll dice ──
  socket.on('roll_dice', ({} = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (g.phase !== 'betting')               return cb({ success: false, error: 'Wrong phase' });

    const roll    = Math.floor(Math.random() * 6) + 1;
    g.lastRoll    = roll;
    g.phase       = 'result';
    g.rollHistory.push(roll);

    // Persist roll to DB so history survives redeploys
    db.prepare('INSERT INTO dice_rolls (tournament_id,round_number,set_number,result) VALUES (?,?,?,?)')
      .run(g.tournamentId, g.round, g.set, roll);

    const isBonus = g.bonusAnimal != null && g.bonusAnimal === roll;
    const mult    = isBonus ? 6 : 3;
    const winners = [];

    for (const b of g.bets) {
      const p = g.players[b.player];
      if (!p) continue;
      // Track individual bets for strike rate
      p.betsPlacedThisSet = (p.betsPlacedThisSet || 0) + 1;
      if (b.aid === roll) {
        const net   = b.amount * (mult - 1);
        p.balance  += net;
        g.coordBalance -= net;
        p.betsWonThisSet = (p.betsWonThisSet || 0) + 1;
        // Award 20 tournament points per winning bet — accumulates across all rounds
        db.prepare(`
          INSERT INTO tournament_players (tournament_id, player_name, total_points)
          VALUES (?, ?, 20)
          ON CONFLICT(tournament_id, player_name) DO UPDATE SET
            total_points = total_points + 20
        `).run(g.tournamentId, b.player);
        winners.push({ player: b.player, bet: b.amount, payout: net, isBonus });
      } else {
        p.balance    -= b.amount;
        g.coordBalance += b.amount;
      }
      if (p.balance < MIN_BET) p.active = false;
    }

    const wa = ANIMALS.find(a => a.id === roll);
    g.roundLog.unshift({
      round: g.round, set: g.set, roll,
      animalName: wa?.name, animalMl: wa?.ml, animalEmoji: wa?.emoji,
      bonusHit: isBonus, bonusAnimal: g.bonusAnimal,
      winners, totalBets: g.bets.reduce((s, b) => s + b.amount, 0)
    });

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true, result: roll });
    saveState(g.code);
  });

  // ── Next betting round (within same set) ──
  socket.on('new_round', ({} = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (g.phase !== 'result')                return cb({ success: false, error: 'Wrong phase' });

    g.phase       = 'betting';
    g.bets        = [];
    g.bonusAnimal = null;
    g.lastRoll    = null;
    for (const n in g.players) if (g.players[n].balance >= MIN_BET) g.players[n].active = true;

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── End set – score it ──
  socket.on('end_set', ({} = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (g.phase !== 'result')                return cb({ success: false, error: 'Must be in result phase' });

    const results = rankSet(g);
    applySet(g, results);
    if (!g.setLog) g.setLog = [];
    g.setLog.push({ set: g.set, results });

    const lastSet = g.set >= SETS_PER_ROUND;
    if (lastSet) {
      for (const pname of g.currentRoundPlayers)
        db.prepare('UPDATE tournament_players SET rounds_played=rounds_played+1 WHERE tournament_id=? AND player_name=?')
          .run(g.tournamentId, pname);
      g.roundEndResults = results;
      g.phase           = 'round_end';
    } else {
      g.setEndResults = results;
      g.phase         = 'set_end';
    }

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true, isLastSet: lastSet });
    saveState(g.code);
  });

  // ── Start next set ──
  socket.on('start_next_set', ({} = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (g.phase !== 'set_end')               return cb({ success: false, error: 'Wrong phase' });

    const cfg2      = getBetConfig();
    g.set          += 1;
    g.phase         = 'betting';
    g.bets          = [];
    g.bonusAnimal   = null;
    g.lastRoll      = null;
    g.setEndResults = null;
    // Balances carry over — just re-activate players who still have enough to bet
    for (const n in g.players) {
      if (g.players[n].balance >= cfg2.min) g.players[n].active = true;
    }

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── Start next round ──
  socket.on('start_next_round', ({} = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (g.phase !== 'round_end')             return cb({ success: false, error: 'Wrong phase' });

    const startBal        = getBetConfig().startingBalance;
    g.round              += 1;
    g.set                 = 1;
    g.phase               = 'betting';
    g.bets                = [];
    g.bonusAnimal         = null;
    g.lastRoll            = null;
    g.roundEndResults     = null;
    g.setLog              = [];
    g.currentRoundPlayers = new Set();
    // Carry forward positive balance; add starting bonus on top
    for (const n in g.players) {
      const prev = g.players[n];
      const carry = Math.max(0, prev.balance || 0);
      g.players[n] = { ...prev, balance: carry + startBal, active: true, betsPlacedThisSet: 0, betsWonThisSet: 0 };
    }

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── Transfer points (coordinator → player) ──
  socket.on('transfer_points', ({ toPlayer, amount } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });

    const amt = parseInt(amount);
    if (!toPlayer || isNaN(amt) || amt <= 0) return cb({ success: false, error: 'Invalid' });
    if (amt > g.coordBalance)                return cb({ success: false, error: 'Insufficient coordinator balance' });

    const p = g.players[toPlayer];
    if (!p) return cb({ success: false, error: 'Player not found' });
    p.balance      += amt;
    p.active        = true;
    g.coordBalance -= amt;

    // Deduct 20 tournament points for coordinator-assisted transfer (penalty for needing help)
    db.prepare(`
      UPDATE tournament_players SET total_points = total_points - 20
      WHERE tournament_id = ? AND player_name = ?
    `).run(g.tournamentId, toPlayer);

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── Remove player (coordinator only) ──
  socket.on('remove_player', ({ playerName } = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });
    if (!playerName || !g.players[playerName]) return cb({ success: false, error: 'Player not found' });

    // Cancel any pending bet from this player for the current round
    g.bets = g.bets.filter(b => b.player !== playerName);
    delete g.players[playerName];

    io.to(g.code).emit('player_removed', { playerName });
    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── Reset current set ──
  socket.on('reset_game', ({} = {}, cb) => {
    if (typeof cb !== 'function') return;
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return cb({ success: false, error: 'Not coordinator' });

    const cfg3 = getBetConfig();
    g.phase       = 'betting';
    g.bets        = [];
    g.bonusAnimal = null;
    g.lastRoll    = null;
    // Restore active status only — balances are NOT reset mid-round
    for (const n in g.players) {
      if (g.players[n].balance >= cfg3.min) g.players[n].active = true;
    }

    io.to(g.code).emit('game_update', serialize(g));
    cb({ success: true });
    saveState(g.code);
  });

  // ── Notify others that dice is rolling (for animation + sound sync) ──
  socket.on('start_rolling', () => {
    const g = findGame(socket);
    if (!g || socket.id !== g.coordSocketId) return;
    socket.to(g.code).emit('dice_rolling'); // send to everyone except coordinator
  });

  // ── Disconnect ──
  socket.on('disconnect', () => {
    for (const code in rooms) {
      if (rooms[code].coordSocketId === socket.id) {
        rooms[code].coordSocketId = null;
        io.to(code).emit('game_update', serialize(rooms[code]));
        saveState(code);
      }
    }
  });
});

// ── Public API (no auth) ──────────────────────────────────────
app.get('/api/public/featured', (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key='featured_code'").get();
  if (!row?.value) return res.json({ featured: null });
  const g = rooms[row.value];
  if (!g) return res.json({ featured: null });
  res.json({ featured: serialize(g) });
});

// ── Admin tournament management endpoints ─────────────────────
function ownedTournament(req, res) {
  const code = (req.params.code || '').toUpperCase();
  const t    = db.prepare('SELECT * FROM tournaments WHERE code=? AND admin_id=?').get(code, req.session.adminId);
  if (!t) { res.json({ success: false, error: 'Tournament not found' }); return null; }
  return { t, code, g: rooms[code] };
}

// Feature a tournament on the landing page
app.post('/api/admin/tournaments/:code/feature', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('featured_code',?)").run(r.code);
  res.json({ success: true });
});

app.post('/api/admin/tournaments/:code/unfeature', adminOnly, (req, res) => {
  ownedTournament(req, res);
  db.prepare("DELETE FROM settings WHERE key='featured_code'").run();
  res.json({ success: true });
});

// Live state for admin management panel
app.get('/api/admin/tournaments/:code/state', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  if (!r.g) return res.json({ success: false, error: 'Not loaded in memory' });
  res.json({ success: true, state: serialize(r.g) });
});

// Remove a player
app.post('/api/admin/tournaments/:code/remove-player', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  const { playerName } = req.body;
  const g = r.g;
  if (!g)                   return res.json({ success: false, error: 'Game not active' });
  if (!g.players[playerName]) return res.json({ success: false, error: 'Player not in game' });

  g.bets = g.bets.filter(b => b.player !== playerName);
  delete g.players[playerName];

  io.to(r.code).emit('player_removed', { playerName });
  io.to(r.code).emit('game_update', serialize(g));
  saveState(r.code);
  res.json({ success: true });
});

// Reset coordinator password
app.post('/api/admin/tournaments/:code/reset-coord-pw', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  const { newPassword } = req.body;
  if (!newPassword?.trim()) return res.json({ success: false, error: 'New password required' });
  const hash = bcrypt.hashSync(newPassword.trim(), 10);
  db.prepare('UPDATE tournaments SET coord_pw_hash=? WHERE code=?').run(hash, r.code);
  res.json({ success: true });
});

// Top up coordinator balance
app.post('/api/admin/tournaments/:code/topup-coord', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  const g = r.g;
  if (!g) return res.json({ success: false, error: 'Game not active' });

  const amt = parseInt(req.body.amount);
  if (isNaN(amt) || amt <= 0) return res.json({ success: false, error: 'Invalid amount' });

  g.coordBalance += amt;
  io.to(r.code).emit('game_update', serialize(g));
  saveState(r.code);
  res.json({ success: true, newBalance: g.coordBalance });
});

// ── Admin: end tournament ─────────────────────────────────────
app.post('/api/admin/tournaments/:code/end', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  if (r.t.status === 'ended') return res.json({ success: false, error: 'Already ended' });

  db.prepare("UPDATE tournaments SET status='ended', updated_at=strftime('%s','now') WHERE id=?").run(r.t.id);

  if (rooms[r.code]) {
    rooms[r.code].tournamentStatus = 'ended';
    rooms[r.code].phase            = 'ended';
    io.to(r.code).emit('tournament_ended', {
      name:        r.t.name,
      leaderboard: getLB(r.t.id),
    });
    io.to(r.code).emit('game_update', serialize(rooms[r.code]));
    saveState(r.code);
  }
  res.json({ success: true });
});

// ── Admin: publish / unpublish final leaderboard ──────────────
app.post('/api/admin/tournaments/:code/publish-result', adminOnly, (req, res) => {
  const r = ownedTournament(req, res); if (!r) return;
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('published_result_code',?)").run(r.code);
  res.json({ success: true });
});

app.post('/api/admin/tournaments/:code/unpublish-result', adminOnly, (req, res) => {
  ownedTournament(req, res);
  db.prepare("DELETE FROM settings WHERE key='published_result_code'").run();
  res.json({ success: true });
});

// ── Public: published final leaderboard ──────────────────────
app.get('/api/public/published-result', (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key='published_result_code'").get();
  if (!row?.value) return res.json({ result: null });
  const t = db.prepare('SELECT * FROM tournaments WHERE code=?').get(row.value);
  if (!t) return res.json({ result: null });
  res.json({ result: { code: t.code, name: t.name, coordName: t.coord_name, leaderboard: getLB(t.id) } });
});

// ── Admin: bet config ─────────────────────────────────────────
app.get('/api/admin/bet-config', adminOnly, (req, res) => {
  res.json({ success: true, config: getBetConfig() });
});

app.post('/api/admin/bet-config', adminOnly, (req, res) => {
  const { min, max, step, startingBalance } = req.body;
  const mn  = parseInt(min);
  const mx  = parseInt(max);
  const stp = parseInt(step);
  const sb  = parseInt(startingBalance);
  if (isNaN(mn) || mn < 1)          return res.json({ success: false, error: 'min must be ≥ 1' });
  if (isNaN(mx) || mx <= mn)        return res.json({ success: false, error: 'max must be > min' });
  if (isNaN(stp) || stp < 1)        return res.json({ success: false, error: 'step must be ≥ 1' });
  if (mn % stp !== 0)               return res.json({ success: false, error: 'min must be a multiple of step' });
  if (isNaN(sb) || sb < mn)         return res.json({ success: false, error: `starting balance must be ≥ min (${mn})` });

  const upsert = db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)");
  upsert.run('bet_min',          String(mn));
  upsert.run('bet_max',          String(mx));
  upsert.run('bet_step',         String(stp));
  upsert.run('starting_balance', String(sb));

  // Broadcast updated config to all active rooms
  for (const code in rooms) {
    io.to(code).emit('game_update', serialize(rooms[code]));
  }

  res.json({ success: true, config: getBetConfig() });
});

// ── Start ─────────────────────────────────────────────────────
const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, () => console.log(`Animal Betting v2 → http://localhost:${PORT}`));
