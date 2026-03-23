const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const QPR = 10, TPQ = 10, MAXP = 1000, MINP = 100;

// ====== LOAD QUESTION BANK (server-side only) ======
const QB = JSON.parse(fs.readFileSync(path.join(__dirname, 'questions.json'), 'utf8'));
const CATEGORIES = Object.keys(QB);
console.log(`Loaded ${CATEGORIES.length} categories, ${CATEGORIES.reduce((s,c) => s + QB[c].length, 0)} questions`);

// ====== UTILS ======
function shuffle(arr) {
  const r = [...arr];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

function pickQuestions(category, count) {
  const bank = QB[category];
  if (!bank) return [];
  return shuffle(bank).slice(0, count).map(q => {
    const correct = q.o[q.a];
    const shuffled = shuffle([...q.o]);
    return { q: q.q, o: shuffled, a: shuffled.indexOf(correct) };
  });
}

function pts(timeLeft) {
  return Math.round(MINP + (MAXP - MINP) * (timeLeft / TPQ));
}

function sendTo(ws, msg) {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

// ====== MATCHMAKING ======
const queue = new Map(); // category -> [{ ws, name, playerId }]
const matches = new Map();
let matchId = 0;

function tryMatch(category) {
  const q = queue.get(category);
  if (!q || q.length < 2) return;
  const p1 = q.shift(), p2 = q.shift();
  if (q.length === 0) queue.delete(category);
  createMatch(category, p1, p2);
}

function createMatch(category, p1, p2) {
  const id = ++matchId;
  const questions = pickQuestions(category, QPR);

  const match = {
    id, category, questions, state: 'countdown', currentQ: 0,
    timerStart: 0, timer: null,
    players: [
      { ws: p1.ws, name: p1.name, pid: p1.playerId, score: 0, answered: false, totalCorrect: 0, totalTime: 0, answers: [] },
      { ws: p2.ws, name: p2.name, pid: p2.playerId, score: 0, answered: false, totalCorrect: 0, totalTime: 0, answers: [] }
    ]
  };
  matches.set(id, match);
  p1.ws._mid = id; p1.ws._pidx = 0;
  p2.ws._mid = id; p2.ws._pidx = 1;

  // Send match found
  const names = match.players.map(p => ({ name: p.name, pid: p.pid }));
  match.players.forEach((p, i) => sendTo(p.ws, {
    type: 'matched', matchId: id, category, opponent: names[1 - i], you: names[i], totalQuestions: QPR
  }));

  // 3.5s countdown then send first question
  setTimeout(() => {
    if (match.state === 'countdown') {
      match.state = 'playing';
      sendQuestion(match);
    }
  }, 3500);
}

function sendQuestion(match) {
  const qi = match.currentQ;
  if (qi >= match.questions.length) {
    endMatch(match);
    return;
  }

  const q = match.questions[qi];
  // Send question WITHOUT the answer
  const clientQ = { q: q.q, o: q.o };
  match.players.forEach(p => {
    p.answered = false;
    sendTo(p.ws, { type: 'question', qi, total: QPR, question: clientQ });
  });

  // Start server-side timer
  match.timerStart = Date.now();
  clearTimeout(match.timer);
  match.timer = setTimeout(() => {
    // Time's up — auto-fail anyone who hasn't answered
    match.players.forEach((p, i) => {
      if (!p.answered) {
        p.answered = true;
        p.answers.push({ qi, correct: false, points: 0, time: TPQ });
        sendTo(p.ws, { type: 'answer_result', qi, correct: false, points: 0, correctIdx: q.a, yourIdx: -1 });
      }
    });
    setTimeout(() => advanceQuestion(match), 1500);
  }, TPQ * 1000 + 500); // slight grace period
}

function handleAnswer(match, pidx, chosenIdx) {
  const p = match.players[pidx];
  if (p.answered || match.state !== 'playing') return;

  p.answered = true;
  const qi = match.currentQ;
  const q = match.questions[qi];
  const elapsed = Math.min(TPQ, (Date.now() - match.timerStart) / 1000);
  const timeLeft = Math.max(0, TPQ - elapsed);
  const correct = chosenIdx === q.a;
  const points = correct ? pts(timeLeft) : 0;

  p.score += points;
  p.totalCorrect += correct ? 1 : 0;
  p.totalTime += elapsed;
  p.answers.push({ qi, correct, points, time: elapsed });

  // Tell this player their result
  sendTo(p.ws, { type: 'answer_result', qi, correct, points, correctIdx: q.a, yourIdx: chosenIdx, timeLeft });

  // Tell opponent this player answered (no details — just that they did)
  const opp = match.players[1 - pidx];
  sendTo(opp.ws, { type: 'opponent_answered', qi, oppScore: p.score, oppCorrect: p.totalCorrect });

  // If both answered, advance
  if (match.players.every(p => p.answered)) {
    clearTimeout(match.timer);
    setTimeout(() => advanceQuestion(match), 1500);
  }
}

function advanceQuestion(match) {
  match.currentQ++;
  if (match.currentQ >= QPR) {
    endMatch(match);
  } else {
    sendQuestion(match);
  }
}

function endMatch(match) {
  match.state = 'results';
  clearTimeout(match.timer);

  const results = match.players.map(p => ({
    name: p.name, pid: p.pid, score: p.score,
    correct: p.totalCorrect, avgTime: p.answers.length > 0 ? (p.totalTime / p.answers.length).toFixed(1) : '0',
    answers: p.answers
  }));

  match.players.forEach((p, i) => {
    sendTo(p.ws, {
      type: 'game_results', category: match.category,
      you: results[i], opponent: results[1 - i],
      questions: match.questions.map(q => ({ q: q.q, o: q.o, a: q.a })) // reveal answers at end
    });
  });
}

function removeFromQueue(ws) {
  for (const [cat, q] of queue.entries()) {
    const idx = q.findIndex(p => p.ws === ws);
    if (idx !== -1) {
      q.splice(idx, 1);
      if (q.length === 0) queue.delete(cat);
      return;
    }
  }
}

// ====== HTTP SERVER (serves HTML + static) ======
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    const fp = path.join(__dirname, 'quizup.html');
    if (fs.existsSync(fp)) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(fs.readFileSync(fp));
      return;
    }
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    status: 'QuizUp Authoritative Server',
    categories: CATEGORIES.length,
    queue: Object.fromEntries([...queue.entries()].map(([k,v]) => [k, v.length])),
    activeMatches: matches.size
  }));
});

// ====== WEBSOCKET ======
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws._mid = null;
  ws._pidx = -1;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'search') {
      removeFromQueue(ws);
      const cat = msg.category;
      const name = msg.name || 'Player';
      const playerId = msg.playerId || name;
      if (!QB[cat]) return sendTo(ws, { type: 'error', msg: 'Invalid category' });
      if (!queue.has(cat)) queue.set(cat, []);
      queue.get(cat).push({ ws, name, playerId });
      sendTo(ws, { type: 'searching', category: cat, queueSize: queue.get(cat).length });
      tryMatch(cat);
    }

    else if (msg.type === 'cancel_search') {
      removeFromQueue(ws);
      sendTo(ws, { type: 'search_cancelled' });
    }

    else if (msg.type === 'answer') {
      const match = matches.get(ws._mid);
      if (!match) return;
      handleAnswer(match, ws._pidx, msg.chosenIdx);
    }

    else if (msg.type === 'rematch') {
      const match = matches.get(ws._mid);
      if (!match || match.state !== 'results') return;
      match.players[ws._pidx].wantsRematch = true;
      if (match.players.every(p => p.wantsRematch)) {
        // Reset and start new match with same players
        const questions = pickQuestions(match.category, QPR);
        match.questions = questions;
        match.currentQ = 0;
        match.state = 'countdown';
        match.players.forEach(p => {
          p.score = 0; p.totalCorrect = 0; p.totalTime = 0;
          p.answers = []; p.answered = false; p.wantsRematch = false;
        });
        const names = match.players.map(p => ({ name: p.name, pid: p.pid }));
        match.players.forEach((p, i) => sendTo(p.ws, {
          type: 'rematch_start', category: match.category, opponent: names[1 - i], totalQuestions: QPR
        }));
        setTimeout(() => {
          if (match.state === 'countdown') {
            match.state = 'playing';
            sendQuestion(match);
          }
        }, 3500);
      } else {
        sendTo(match.players[1 - ws._pidx].ws, { type: 'opponent_wants_rematch' });
        sendTo(ws, { type: 'rematch_pending' });
      }
    }

    else if (msg.type === 'leave_match') {
      const match = matches.get(ws._mid);
      if (match) {
        clearTimeout(match.timer);
        const opp = match.players[1 - ws._pidx];
        sendTo(opp.ws, { type: 'opponent_left' });
        opp.ws._mid = null;
        matches.delete(ws._mid);
      }
      ws._mid = null;
    }

    // Return list of categories and question counts (for client menu)
    else if (msg.type === 'get_categories') {
      sendTo(ws, {
        type: 'categories',
        data: CATEGORIES.map(c => ({ id: c, count: QB[c].length }))
      });
    }
  });

  ws.on('close', () => {
    removeFromQueue(ws);
    const match = matches.get(ws._mid);
    if (match) {
      clearTimeout(match.timer);
      const oi = match.players.findIndex(p => p.ws !== ws);
      if (oi !== -1) sendTo(match.players[oi].ws, { type: 'opponent_disconnected' });
      matches.delete(ws._mid);
    }
  });
});

server.listen(PORT, () => {
  console.log(`\n  ╔══════════════════════════════════════════════╗`);
  console.log(`  ║   QuizUp! Authoritative Matchmaking Server   ║`);
  console.log(`  ║   http://localhost:${PORT}                        ║`);
  console.log(`  ║                                              ║`);
  console.log(`  ║   Questions: ${String(CATEGORIES.reduce((s,c) => s + QB[c].length, 0)).padEnd(6)}(${CATEGORIES.length} categories)        ║`);
  console.log(`  ║   Server controls: timer, scoring, answers   ║`);
  console.log(`  ║   Client receives: 1 question at a time      ║`);
  console.log(`  ╚══════════════════════════════════════════════╝\n`);
});
