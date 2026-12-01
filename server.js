const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const server = http.createServer((req, res) => {
  if (req.url.split('?')[0] === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HTML);
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server });

const CARTAS = {
  caballero: { op: 'suma', coste: 2, hp: 120, dps: 25, v: 40, min: 1 },
  arquero:   { op: 'mult', coste: 3, hp: 60, dps: 20, v: 48, min: 2 },
  gigante:   { op: 'div', coste: 4, hp: 300, dps: 15, v: 22, min: 3 },
  mago:      { op: 'frac', coste: 4, hp: 150, dps: 45, v: 35, min: 4 },
  dragon:    { op: 'fmul', coste: 5, hp: 200, dps: 40, v: 38, min: 5 }
};
const salas = new Map();
let uid = 1;

const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const gcd = (a, b) => b ? gcd(b, a % b) : Math.abs(a);
function fr(n, d) { const k = gcd(n, d) || 1; n /= k; d /= k; if (d < 0) { n = -n; d = -d; } return { n, d }; }
const fmt = f => f.d === 1 ? '' + f.n : f.n + '/' + f.d;

function problema(op, L) {
  let q, ans;
  if (op === 'suma') {
    const hi = L === 1 ? 10 : L === 2 ? 50 : 100;
    let a = rnd(1, hi), b = rnd(1, hi);
    if (Math.random() < 0.5) { q = `${a} + ${b}`; ans = '' + (a + b); }
    else { if (b > a) [a, b] = [b, a]; q = `${a} − ${b}`; ans = '' + (a - b); }
  } else if (op === 'mult') {
    const a = rnd(2, L === 2 ? 5 : 10), b = rnd(2, 10);
    q = `${a} × ${b}`; ans = '' + (a * b);
  } else if (op === 'div') {
    const b = rnd(2, L >= 4 ? 12 : 9), k = rnd(2, 10);
    q = `${b * k} ÷ ${b}`; ans = '' + k;
  } else if (op === 'frac') {
    const d1 = rnd(2, 6), d2 = L === 4 ? d1 : rnd(2, 6);
    let a = rnd(1, d1 - 1), c = rnd(1, d2 - 1);
    if (Math.random() < 0.5) { q = `${a}/${d1} + ${c}/${d2}`; ans = fmt(fr(a * d2 + c * d1, d1 * d2)); }
    else { if (a / d1 < c / d2) [a, c] = [c, a]; q = `${a}/${d1} − ${c}/${d2}`; ans = fmt(fr(a * d2 - c * d1, d1 * d2)); }
  } else {
    const a = rnd(1, 5), b = rnd(2, 6), c = rnd(1, 5), d = rnd(2, 6);
    if (Math.random() < 0.5) { q = `${a}/${b} × ${c}/${d}`; ans = fmt(fr(a * c, b * d)); }
    else { q = `${a}/${b} ÷ ${c}/${d}`; ans = fmt(fr(a * d, b * c)); }
  }
  let word = false;
  if (L >= 2 && (op === 'suma' || op === 'mult') && Math.random() < 0.35) {
    word = true;
    if (op === 'suma') { const a = rnd(3, 30), b = rnd(2, 20); q = `Ana tiene ${a} canicas y gana ${b} más. ¿Cuántas tiene ahora?`; ans = '' + (a + b); }
    else { const a = rnd(2, 8), b = rnd(3, 9); q = `Hay ${a} cajas con ${b} lápices cada una. ¿Cuántos lápices hay en total?`; ans = '' + (a * b); }
  }
  return { q, ans, word };
}

function opciones(ans) {
  const set = new Set([ans]);
  for (let i = 0; set.size < 4 && i < 60; i++) {
    if (ans.includes('/')) {
      const [n, d] = ans.split('/').map(Number);
      set.add(fmt(fr(Math.max(1, n + rnd(-3, 3)), Math.max(2, d + rnd(-2, 2)))));
    } else {
      const v = +ans, c = v + rnd(-6, 6);
      if (c >= 0 && c !== v) set.add('' + c);
    }
  }
  return [...set].sort(() => Math.random() - 0.5);
}

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

function difundirSala(s) {
  const lista = s.jugadores.map(j => ({ i: j.idx, n: j.nombre }));
  s.jugadores.forEach(j => send(j.ws, { t: 'sala', code: s.code, estado: s.estado, jugadores: lista, miIdx: j.idx, host: s.host === j }));
}

function iniciar(s) {
  const n = s.jugadores.length;
  s.estado = 'juego'; s.tiempo = 180; s.units = [];
  s.jugadores.forEach((j, i) => {
    const a = Math.PI / 2 + 2 * Math.PI * i / n;
    j.torre = { x: 0.5 + 0.36 * Math.cos(a), y: 0.5 + 0.42 * Math.sin(a) };
    j.elix = 4; j.tHP = 1000; j.vivo = true; j.ok = 0; j.total = 0; j.pend = null;
  });
  s.jugadores.forEach(j => send(j.ws, { t: 'inicio' }));
}

function objetivoAuto(s, o) {
  const rivales = s.jugadores.filter(j => j.idx !== o && j.vivo);
  if (!rivales.length) return null;
  return rivales.reduce((a, b) => (b.tHP < a.tHP ? b : a));
}

function manejar(s, j, m) {
  if (m.t === 'start') {
    if (s.estado === 'espera' && s.host === j && s.jugadores.length >= 2) iniciar(s);
    return;
  }
  if (m.t === 'again') {
    if (s.estado === 'fin' && s.host === j && s.jugadores.length >= 2) { s.estado = 'espera'; difundirSala(s); }
    return;
  }
  if (s.estado !== 'juego' || !j.vivo) return;
  if (m.t === 'req') {
    const c = CARTAS[m.k];
    if (!c || j.nivel < c.min || j.elix < c.coste || j.pend) return;
    const valido = Number.isInteger(m.target) && m.target !== j.idx && s.jugadores[m.target] && s.jugadores[m.target].vivo;
    const p = problema(c.op, j.nivel);
    j.pend = { k: m.k, target: valido ? m.target : null, ans: p.ans };
    send(j.ws, { t: 'q', enun: p.q, word: p.word, opts: opciones(p.ans) });
  } else if (m.t === 'ans' && j.pend) {
    const { k, target, ans } = j.pend, c = CARTAS[k];
    j.pend = null; j.total++;
    if (String(m.val) === ans) {
      j.ok++;
      if (j.elix >= c.coste) {
        j.elix -= c.coste;
        s.units.push({ id: uid++, o: j.idx, k, x: j.torre.x, y: j.torre.y, target, hp: c.hp, dps: c.dps, v: c.v / 350 });
      }
      send(j.ws, { t: 'r', ok: true, ans });
    } else {
      j.elix = Math.max(0, j.elix - 1);
      send(j.ws, { t: 'r', ok: false, ans });
    }
  }
}

function tick(s) {
  if (s.estado !== 'juego') return;
  const dt = 0.05;
  s.tiempo -= dt;
  s.jugadores.forEach(j => { if (j.vivo) j.elix = Math.min(10, j.elix + dt / 2); });
  for (const u of s.units) {
    const e = s.units.find(o => o.o !== u.o && o.hp > 0 && Math.hypot(o.x - u.x, o.y - u.y) < 0.04);
    if (e) { e.hp -= u.dps * dt; continue; }
    let T = u.target !== null ? s.jugadores[u.target] : null;
    if (!T || !T.vivo) { T = objetivoAuto(s, u.o); u.target = T ? T.idx : null; }
    if (!T) continue;
    const dx = T.torre.x - u.x, dy = T.torre.y - u.y, d = Math.hypot(dx, dy);
    if (d < 0.07) { T.tHP -= u.dps * dt; continue; }
    u.x += dx / d * u.v * dt; u.y += dy / d * u.v * dt;
  }
  s.units = s.units.filter(u => u.hp > 0);
  s.jugadores.forEach(j => { if (j.vivo && j.tHP <= 0) { j.vivo = false; j.tHP = 0; j.pend = null; } });
  const vivos = s.jugadores.filter(j => j.vivo);
  if (vivos.length <= 1 || s.tiempo <= 0) return terminar(s);
  const torres = s.jugadores.map(o => ({ i: o.idx, n: o.nombre, x: o.torre.x, y: o.torre.y, tHP: o.tHP, vivo: o.vivo }));
  const units = s.units.map(u => ({ id: u.id, o: u.o, k: u.k, x: u.x, y: u.y, hp: u.hp, max: CARTAS[u.k].hp }));
  s.jugadores.forEach(j => {
    if (!j.conectado) return;
    send(j.ws, { t: 's', tiempo: s.tiempo, estado: s.estado,
      yo: { idx: j.idx, n: j.nombre, nivel: j.nivel, elix: j.elix, tHP: j.tHP, vivo: j.vivo, ok: j.ok, total: j.total },
      torres, units });
  });
}

function terminar(s) {
  s.estado = 'fin';
  const vivos = s.jugadores.filter(j => j.vivo);
  let ganador = null;
  if (vivos.length === 1) ganador = vivos[0];
  else if (s.tiempo <= 0 && vivos.length > 1) {
    const mx = Math.max(...vivos.map(j => j.tHP));
    const top = vivos.filter(j => j.tHP === mx);
    if (top.length === 1) ganador = top[0];
  }
  const ranking = [...s.jugadores].sort((a, b) => b.tHP - a.tHP).map(j => ({ n: j.nombre, tHP: j.tHP }));
  s.jugadores.forEach(j => {
    const pct = j.total ? Math.round(j.ok / j.total * 100) : 0;
    let nivel = j.nivel;
    if (j.total >= 5) {
      if (pct >= 80) nivel = Math.min(5, nivel + 1);
      else if (pct < 50) nivel = Math.max(1, nivel - 1);
    }
    j.nivel = nivel;
    const res = ganador === null ? 'empate' : ganador === j ? 'victoria' : 'derrota';
    send(j.ws, { t: 'fin', resultado: res, ganador: ganador ? ganador.nombre : null, ranking, ok: j.ok, total: j.total, pct, nivelNuevo: nivel, host: s.host === j });
  });
}

wss.on('connection', ws => {
  let s = null, j = null;
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'join' && !j) {
      const code = String(m.sala || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
      if (!code) return send(ws, { t: 'err', msg: 'Falta el código de la sala' });
      s = salas.get(code);
      if (!s) { s = { code, jugadores: [], units: [], estado: 'espera', tiempo: 180, host: null }; salas.set(code, s); }
      if (s.estado !== 'espera') return send(ws, { t: 'err', msg: 'Esa partida ya empezó. Pide un código nuevo.' });
      if (s.jugadores.length >= 4) return send(ws, { t: 'err', msg: 'La sala está llena (máximo 4 jugadores).' });
      j = { ws, idx: s.jugadores.length, nombre: String(m.nombre || 'Jugador').slice(0, 14), nivel: Math.max(1, Math.min(5, +m.nivel || 1)), conectado: true, vivo: true, elix: 4, tHP: 1000, ok: 0, total: 0, pend: null, torre: null };
      s.jugadores.push(j);
      if (!s.host) s.host = j;
      difundirSala(s);
    } else if (j && s) {
      manejar(s, j, m);
    }
  });
  ws.on('close', () => {
    if (!s || !j) return;
    j.conectado = false;
    if (s.estado === 'espera') {
      s.jugadores = s.jugadores.filter(x => x !== j);
      s.jugadores.forEach((x, i) => { x.idx = i; });
      if (s.host === j) s.host = s.jugadores[0] || null;
    } else {
      j.vivo = false;
      if (s.estado === 'juego' && s.jugadores.filter(x => x.vivo).length <= 1) terminar(s);
    }
    if (!s.jugadores.some(x => x.conectado)) salas.delete(s.code);
    else if (s.estado === 'espera') difundirSala(s);
  });
});

setInterval(() => salas.forEach(tick), 50);
server.listen(PORT, () => console.log(`Batalla Matemática en http://localhost:${PORT}`));
