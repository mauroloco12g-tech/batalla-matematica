const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const DATA_DIR = path.join(__dirname, 'datos');
const DATA_FILE = path.join(DATA_DIR, 'registro.json');
const TOTAL_RONDAS = 10;
const TIEMPO_MIN = 5, TIEMPO_MAX = 60, TIEMPO_DEF = 15;
const FORMATOS = ['cuentas', 'problemas', 'mixto'];

let registro = { partidas: [], perfiles: {} };
try { registro = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}

function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(registro));
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) { console.log('No pude guardar el registro:', e.message); }
}

const server = http.createServer((req, res) => {
  const ruta = req.url.split('?')[0];
  if (ruta === '/api/ranking') {
    const lista = Object.values(registro.perfiles)
      .sort((a, b) => b.victorias - a.victorias || b.rondas - a.rondas || b.partidas - a.partidas)
      .slice(0, 20);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(lista));
  }
  if (ruta === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(HTML);
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server });

// Niveles: rangos de los operandos para cada operación
const NIVELES = {
  pr1: { nom: 'Principiante 1', sr: [1, 10],     m1: [1, 5],    m2: [1, 10],   d: [2, 5],    k: [1, 10] },
  pr2: { nom: 'Principiante 2', sr: [1, 50],     m1: [1, 10],   m2: [1, 10],   d: [2, 10],   k: [1, 12] },
  in1: { nom: 'Intermedio 1',   sr: [10, 200],   m1: [2, 9],    m2: [10, 20],  d: [2, 10],   k: [2, 20] },
  in2: { nom: 'Intermedio 2',   sr: [100, 500],  m1: [10, 30],  m2: [2, 12],   d: [2, 12],   k: [10, 50] },
  av1: { nom: 'Avanzado 1',     sr: [100, 999],  m1: [10, 50],  m2: [10, 50],  d: [6, 20],   k: [10, 60] },
  av2: { nom: 'Avanzado 2',     sr: [1000, 9999], m1: [100, 400], m2: [11, 30], d: [10, 30],  k: [20, 99] },
  av3: { nom: 'Avanzado 3',     sr: [1000, 99999], m1: [100, 999], m2: [10, 99], d: [10, 99],  k: [10, 99] }
};
const OPS = ['suma', 'resta', 'mult', 'div'];

const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const pick = arr => arr[Math.floor(Math.random() * arr.length)];

function generar(ops, nivel, formato) {
  const L = NIVELES[nivel] || NIVELES.pr1;
  const op = pick(ops);
  const esProblema = formato === 'problemas' || (formato === 'mixto' && Math.random() < 0.5);
  let q, ans;
  if (esProblema) {
    if (op === 'suma') {
      const a = rnd(...L.sr), b = rnd(...L.sr);
      const t = [
        `Ana tiene ${a} canicas y gana ${b} más. ¿Cuántas canicas tiene ahora?`,
        `En una tienda vendieron ${a} boletos por la mañana y ${b} por la tarde. ¿Cuántos boletos vendieron en total?`,
        `Pedro ahorró ${a} pesos la semana pasada y ${b} esta semana. ¿Cuánto tiene ahorrado?`
      ];
      q = pick(t); ans = a + b;
    } else if (op === 'resta') {
      let a = rnd(...L.sr), b = rnd(...L.sr); if (b > a) [a, b] = [b, a];
      const t = [
        `Luis tenía ${a} dulces y regaló ${b}. ¿Cuántos dulces le quedan?`,
        `Un tren llevaba ${a} pasajeros y en la siguiente estación bajaron ${b}. ¿Cuántos pasajeros quedan?`,
        `María tenía ${a} hojas y usó ${b} para una tarea. ¿Cuántas hojas le sobran?`
      ];
      q = pick(t); ans = a - b;
    } else if (op === 'mult') {
      const a = rnd(...L.m1), b = rnd(...L.m2);
      const t = [
        `Hay ${a} cajas con ${b} lápices cada una. ¿Cuántos lápices hay en total?`,
        `Un estadio tiene ${a} filas con ${b} asientos cada una. ¿Cuántos asientos hay?`,
        `Cada bolsa tiene ${b} caramelos. Si compramos ${a} bolsas, ¿cuántos caramelos son?`
      ];
      q = pick(t); ans = a * b;
    } else {
      const d = rnd(...L.d), k = rnd(...L.k);
      const t = [
        `Se reparten ${d * k} galletas en partes iguales entre ${d} niños. ¿Cuántas recibe cada niño?`,
        `Una maestra tiene ${d * k} hojas y las reparte por igual entre ${d} grupos. ¿Cuántas hojas recibe cada grupo?`
      ];
      q = pick(t); ans = k;
    }
  } else if (op === 'suma' || op === 'resta') {
    let a = rnd(...L.sr), b = rnd(...L.sr);
    if (op === 'suma') { q = `${a} + ${b}`; ans = a + b; }
    else { if (b > a) [a, b] = [b, a]; q = `${a} − ${b}`; ans = a - b; }
  } else if (op === 'mult') {
    const a = rnd(...L.m1), b = rnd(...L.m2);
    q = `${a} × ${b}`; ans = a * b;
  } else {
    const d = rnd(...L.d), k = rnd(...L.k);
    q = `${d * k} ÷ ${d}`; ans = k;
  }
  const set = new Set([ans]);
  const margen = Math.max(2, Math.round(ans * 0.2));
  for (let i = 0; set.size < 4 && i < 100; i++) {
    const c = ans + rnd(-margen, margen);
    if (c >= 0 && c !== ans) set.add(c);
  }
  return { q, ans: String(ans), opts: [...set].map(String).sort(() => Math.random() - 0.5), problema: esProblema };
}

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const puntos = s => s.jugadores.map(j => j.puntos);
const nombres = s => s.jugadores.map(j => j.nombre);

function difundirSala(s) {
  const lista = s.jugadores.map(j => ({ i: j.idx, n: j.nombre }));
  s.jugadores.forEach(j => send(j.ws, { t: 'sala', code: s.code, estado: s.estado, jugadores: lista, miIdx: j.idx, host: s.host === j, config: s.config }));
}

function iniciar(s) {
  s.estado = 'juego';
  s.ronda = 0;
  s.jugadores.forEach(j => { j.puntos = 0; });
  s.jugadores.forEach(j => send(j.ws, { t: 'inicio' }));
  setTimeout(() => nuevaRonda(s), 1500);
}

function nuevaRonda(s) {
  if (s.estado !== 'juego') return;
  s.ronda++;
  if (s.ronda > TOTAL_RONDAS) return finalizar(s, false);
  const p = generar(s.config.ops, s.config.nivel, s.config.formato);
  const LIMITE_MS = s.config.tiempo * 1000;
  s.r = { ans: p.ans, bloq: new Set(), abierta: true, limite: Date.now() + LIMITE_MS };
  const opts = s.config.modo === 'opcion' ? p.opts : null;
  s.jugadores.forEach(j => send(j.ws, { t: 'ronda', n: s.ronda, total: TOTAL_RONDAS, enun: p.q, opts, modo: s.config.modo, problema: p.problema, limite: LIMITE_MS, puntos: puntos(s), nombres: nombres(s) }));
  clearTimeout(s.timer);
  s.timer = setTimeout(() => cerrarRonda(s, null), LIMITE_MS);
}

function cerrarRonda(s, ganador) {
  if (!s.r || !s.r.abierta) return;
  s.r.abierta = false;
  clearTimeout(s.timer);
  if (ganador) ganador.puntos++;
  s.jugadores.forEach(j => send(j.ws, { t: 'cierre', ganador: ganador ? ganador.idx : null, ans: s.r.ans, puntos: puntos(s) }));
  s.timer = setTimeout(() => nuevaRonda(s), 2000);
}

function finalizar(s, abandono) {
  if (s.estado === 'fin') return;
  s.estado = 'fin';
  clearTimeout(s.timer);
  const conectados = s.jugadores.filter(j => j.conectado);
  let ganador = null;
  if (abandono && conectados.length === 1) ganador = conectados[0];
  else {
    const mx = Math.max(...s.jugadores.map(j => j.puntos));
    const top = s.jugadores.filter(j => j.puntos === mx);
    if (top.length === 1) ganador = top[0];
  }
  const fecha = new Date().toISOString();
  registro.partidas.unshift({ fecha, sala: s.code, nivel: s.config.nivel, ops: s.config.ops, nombres: nombres(s), puntos: puntos(s), ganador: ganador ? ganador.nombre : null });
  registro.partidas = registro.partidas.slice(0, 500);
  s.jugadores.forEach(j => {
    const clave = j.nombre.toLowerCase();
    const perfil = registro.perfiles[clave] || (registro.perfiles[clave] = { nombre: j.nombre, partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
    perfil.nombre = j.nombre;
    perfil.partidas++;
    perfil.rondas += j.puntos;
    if (ganador === null) perfil.empates = (perfil.empates || 0) + 1;
    else if (ganador === j) perfil.victorias++;
    else perfil.derrotas = (perfil.derrotas || 0) + 1;
  });
  guardar();
  s.jugadores.forEach(j => send(j.ws, { t: 'fin', ganador: ganador ? ganador.idx : null, nombres: nombres(s), puntos: puntos(s), host: s.host === j, abandono }));
}

function manejar(s, j, m) {
  if (m.t === 'config') {
    if (s.estado === 'espera' && s.host === j) {
      const ops = OPS.filter(o => Array.isArray(m.ops) && m.ops.includes(o));
      s.config.ops = ops.length ? ops : ['suma'];
      if (NIVELES[m.nivel]) s.config.nivel = m.nivel;
      if (m.modo === 'opcion' || m.modo === 'escribir') s.config.modo = m.modo;
      if (FORMATOS.includes(m.formato)) s.config.formato = m.formato;
      const t = Math.round(+m.tiempo);
      if (!isNaN(t)) s.config.tiempo = Math.min(TIEMPO_MAX, Math.max(TIEMPO_MIN, t));
      difundirSala(s);
    }
    return;
  }
  if (m.t === 'start') {
    if (s.estado === 'espera' && s.host === j && s.jugadores.length === 2) { difundirSala(s); iniciar(s); }
    return;
  }
  if (m.t === 'again') {
    if (s.estado === 'fin' && s.host === j && s.jugadores.length === 2) { s.estado = 'espera'; difundirSala(s); }
    return;
  }
  if (m.t === 'resp' && s.estado === 'juego' && s.r && s.r.abierta && !s.r.bloq.has(j.idx)) {
    if (String(m.val).trim() === s.r.ans) return cerrarRonda(s, j);
    s.r.bloq.add(j.idx);
    send(j.ws, { t: 'fallo' });
    if (s.r.bloq.size >= s.jugadores.length) cerrarRonda(s, null);
  }
}

wss.on('connection', ws => {
  let s = null, j = null;
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'join' && !j) {
      const code = String(m.sala || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
      if (!code) return send(ws, { t: 'err', msg: 'Escribe el código de la sala.' });
      s = salas.get(code);
      if (!s) {
        s = { code, jugadores: [], estado: 'espera', host: null, config: { ops: [...OPS], nivel: 'pr1', modo: 'opcion', tiempo: TIEMPO_DEF, formato: 'cuentas' }, ronda: 0, r: null, timer: null };
        salas.set(code, s);
      }
      if (s.estado !== 'espera') return send(ws, { t: 'err', msg: 'Esa partida ya empezó. Usa otro código.' });
      if (s.jugadores.length >= 2) return send(ws, { t: 'err', msg: 'La sala ya tiene dos jugadores.' });
      j = { ws, idx: s.jugadores.length, nombre: String(m.nombre || 'Jugador').trim().slice(0, 16) || 'Jugador', conectado: true, puntos: 0 };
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
      if (s.jugadores.some(x => x.conectado)) difundirSala(s);
    } else if (s.estado === 'juego') {
      finalizar(s, true);
    }
    if (!s.jugadores.some(x => x.conectado)) salas.delete(s.code);
  });
});

const salas = new Map();
server.listen(PORT, () => console.log(`Duelo Matemático en http://localhost:${PORT}`));
