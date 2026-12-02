const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const DATA_DIR = path.join(__dirname, 'datos');
const DATA_FILE = path.join(DATA_DIR, 'registro.json');
let registro = { partidas: [], perfiles: {} };
try { registro = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}

function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(registro));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.log('No pude guardar el registro:', e.message); }
}

function ranking() {
  return Object.values(registro.perfiles)
    .map(p => ({ nombre: p.nombre, partidas: p.partidas, victorias: p.victorias, pct: p.total ? Math.round(p.ok / p.total * 100) : 0, nivel: p.nivel }))
    .sort((a, b) => b.victorias - a.victorias || b.pct - a.pct || b.partidas - a.partidas)
    .slice(0, 20);
}

const server = http.createServer((req, res) => {
  const ruta = req.url.split('?')[0];
  if (ruta === '/api/ranking') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(ranking()));
  }
  if (ruta === '/api/partidas') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(registro.partidas.slice(0, 20)));
  }
  if (ruta === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HTML);
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server });

const OPS = ['suma', 'resta', 'mult', 'div'];
const CARTAS = {
  caballero: { op: 'suma', coste: 2, hp: 120, dps: 25, v: 40, min: 1 },
  arquero:   { op: 'resta', coste: 2, hp: 90, dps: 22, v: 44, min: 1 },
  gigante:   { op: 'mult', coste: 3, hp: 260, dps: 16, v: 22, min: 2 },
  mago:      { op: 'div', coste: 3, hp: 150, dps: 40, v: 34, min: 2 },
  dragon:    { op: 'mixto', coste: 4, hp: 200, dps: 40, v: 38, min: 3 }
};
const TOPE = [10, 30, 60, 100, 200];   // rangos de suma y resta por nivel
const FACTOR = [5, 9, 12, 15, 25];     // factores de multiplicación y división por nivel
const salas = new Map();
let uid = 1;

const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

function problema(op, L, conPalabras) {
  let q, ans, word = false;
  const hi = TOPE[L - 1], f = FACTOR[L - 1];
  if (conPalabras && L >= 2 && Math.random() < 0.4) {
    word = true;
    if (op === 'suma') {
      const a = rnd(3, Math.floor(hi / 2)), b = rnd(2, Math.floor(hi / 2));
      q = `Ana tiene ${a} canicas y gana ${b} más. ¿Cuántas tiene ahora?`; ans = a + b;
    } else if (op === 'resta') {
      const a = rnd(Math.floor(hi / 2), hi), b = rnd(1, a - 1);
      q = `Luis tenía ${a} dulces y regaló ${b}. ¿Cuántos le quedan?`; ans = a - b;
    } else if (op === 'mult') {
      const a = rnd(2, 9), b = rnd(2, Math.min(12, f));
      q = `Hay ${a} cajas con ${b} lápices cada una. ¿Cuántos lápices hay en total?`; ans = a * b;
    } else {
      const b = rnd(2, 6), k = rnd(2, Math.min(10, f));
      q = `Tengo ${b * k} galletas para repartir en partes iguales entre ${b} amigos. ¿Cuántas le tocan a cada uno?`; ans = k;
    }
  } else if (op === 'suma') {
    const a = rnd(1, hi), b = rnd(1, hi); q = `${a} + ${b}`; ans = a + b;
  } else if (op === 'resta') {
    let a = rnd(1, hi), b = rnd(1, hi); if (b > a) [a, b] = [b, a];
    q = `${a} − ${b}`; ans = a - b;
  } else if (op === 'mult') {
    const a = rnd(2, f), b = rnd(2, Math.min(12, f));
    q = `${a} × ${b}`; ans = a * b;
  } else {
    const b = rnd(2, Math.min(12, f)), k = rnd(2, f);
    q = `${b * k} ÷ ${b}`; ans = k;
  }
  return { q, ans: String(ans), word };
}

function opciones(ans) {
  const set = new Set([ans]);
  for (let i = 0; set.size < 4 && i < 80; i++) {
    const v = +ans, c = v + rnd(-Math.max(3, Math.round(v * 0.3)), Math.max(3, Math.round(v * 0.3)));
    if (c >= 0 && c !== v) set.add('' + c);
  }
  return [...set].sort(() => Math.random() - 0.5);
}

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const nivelPartida = j => Math.min(5, j.nivel + Math.floor(j.racha / 4));

function disponible(s, k) {
  const c = CARTAS[k];
  if (!c) return false;
  return c.op === 'mixto' ? s.ops.length >= 2 : s.ops.includes(c.op);
}

function difundirSala(s) {
  const lista = s.jugadores.map(j => ({ i: j.idx, n: j.nombre }));
  const config = { ops: s.ops, palabras: s.palabras };
  s.jugadores.forEach(j => send(j.ws, { t: 'sala', code: s.code, estado: s.estado, jugadores: lista, miIdx: j.idx, host: s.host === j, config }));
}

function iniciar(s) {
  const n = s.jugadores.length;
  s.estado = 'juego'; s.tiempo = 180; s.units = [];
  s.jugadores.forEach((j, i) => {
    const a = Math.PI / 2 + 2 * Math.PI * i / n;
    j.torre = { x: 0.5 + 0.36 * Math.cos(a), y: 0.5 + 0.42 * Math.sin(a) };
    j.elix = 4; j.tHP = 1000; j.vivo = true; j.ok = 0; j.total = 0; j.racha = 0; j.pend = null;
  });
  s.jugadores.forEach(j => send(j.ws, { t: 'inicio' }));
}

function objetivoAuto(s, o) {
  const rivales = s.jugadores.filter(j => j.idx !== o && j.vivo);
  if (!rivales.length) return null;
  return rivales.reduce((a, b) => (b.tHP < a.tHP ? b : a));
}

function manejar(s, j, m) {
  if (m.t === 'config') {
    if (s.estado === 'espera' && s.host === j) {
      const ops = OPS.filter(o => Array.isArray(m.ops) && m.ops.includes(o));
      s.ops = ops.length ? ops : ['suma'];
      s.palabras = !!m.palabras;
      difundirSala(s);
    }
    return;
  }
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
    if (!c || !disponible(s, m.k) || j.nivel < c.min || j.elix < c.coste || j.pend) return;
    const valido = Number.isInteger(m.target) && m.target !== j.idx && s.jugadores[m.target] && s.jugadores[m.target].vivo;
    const op = c.op === 'mixto' ? pick(s.ops) : c.op;
    const p = problema(op, nivelPartida(j), s.palabras);
    j.pend = { k: m.k, target: valido ? m.target : null, ans: p.ans };
    send(j.ws, { t: 'q', enun: p.q, word: p.word, opts: opciones(p.ans), nivelP: nivelPartida(j), op });
  } else if (m.t === 'ans' && j.pend) {
    const { k, target, ans } = j.pend, c = CARTAS[k];
    j.pend = null; j.total++;
    if (String(m.val) === ans) {
      j.ok++; j.racha++;
      if (j.elix >= c.coste) {
        j.elix -= c.coste;
        s.units.push({ id: uid++, o: j.idx, k, x: j.torre.x, y: j.torre.y, target, hp: c.hp, dps: c.dps, v: c.v / 350 });
      }
      send(j.ws, { t: 'r', ok: true, ans, racha: j.racha, nivelP: nivelPartida(j) });
    } else {
      j.racha = 0;
      j.elix = Math.max(0, j.elix - 1);
      send(j.ws, { t: 'r', ok: false, ans, racha: 0, nivelP: nivelPartida(j) });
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
      yo: { idx: j.idx, n: j.nombre, nivel: j.nivel, nivelP: nivelPartida(j), racha: j.racha, elix: j.elix, tHP: j.tHP, vivo: j.vivo, ok: j.ok, total: j.total },
      torres, units });
  });
}

function registrarPartida(s, ganador) {
  const fecha = new Date().toISOString();
  const jugadores = s.jugadores.map(j => ({
    nombre: j.nombre, ok: j.ok, total: j.total,
    pct: j.total ? Math.round(j.ok / j.total * 100) : 0,
    tHP: j.tHP, nivel: j.nivel,
    resultado: ganador === null ? 'empate' : ganador === j ? 'victoria' : 'derrota'
  }));
  registro.partidas.unshift({ id: Date.now().toString(36) + (uid++), fecha, sala: s.code, duracionS: Math.round(180 - s.tiempo), jugadores });
  registro.partidas = registro.partidas.slice(0, 500);
  s.jugadores.forEach((j, i) => {
    const clave = j.nombre.toLowerCase();
    const perfil = registro.perfiles[clave] || (registro.perfiles[clave] = { nombre: j.nombre, partidas: 0, victorias: 0, ok: 0, total: 0, nivel: j.nivel, historial: [] });
    perfil.nombre = j.nombre;
    perfil.partidas++;
    if (jugadores[i].resultado === 'victoria') perfil.victorias++;
    perfil.ok += j.ok; perfil.total += j.total; perfil.nivel = j.nivel;
    perfil.historial.unshift({ fecha, sala: s.code, resultado: jugadores[i].resultado, pct: jugadores[i].pct });
    perfil.historial = perfil.historial.slice(0, 20);
  });
  guardar();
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
  registrarPartida(s, ganador);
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
      if (!s) { s = { code, jugadores: [], units: [], estado: 'espera', tiempo: 180, host: null, ops: [...OPS], palabras: true }; salas.set(code, s); }
      if (s.estado !== 'espera') return send(ws, { t: 'err', msg: 'Esa partida ya empezó. Pide un código nuevo.' });
      if (s.jugadores.length >= 4) return send(ws, { t: 'err', msg: 'La sala está llena (máximo 4 jugadores).' });
      j = { ws, idx: s.jugadores.length, nombre: String(m.nombre || 'Jugador').slice(0, 14), nivel: Math.max(1, Math.min(5, +m.nivel || 1)), racha: 0, conectado: true, vivo: true, elix: 4, tHP: 1000, ok: 0, total: 0, pend: null, torre: null };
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
