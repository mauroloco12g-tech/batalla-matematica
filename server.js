const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const DATA_DIR = path.join(__dirname, 'datos');
const DATA_FILE = path.join(DATA_DIR, 'registro.json');
const FORMATOS = ['cuentas', 'problemas', 'mixto'];

const AJUSTES_DEF = { rondas: 10, tiempoMin: 5, tiempoMax: 60, tiempoDef: 15, nombresPublicos: false };
let registro = { partidas: [], perfiles: {}, ajustes: { ...AJUSTES_DEF } };
try { registro = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) {}
registro.ajustes = { ...AJUSTES_DEF, ...(registro.ajustes || {}) };
const ajustes = () => registro.ajustes;
const ADMIN_PASS = process.env.ADMIN_PASSWORD || '';
const tokens = new Map();
const intentosFallidos = new Map();
const iniciales = n => { const p = String(n).trim().split(/\s+/); return p.length === 1 ? p[0] : p[0] + ' ' + p[p.length - 1][0] + '.'; };
function bloqueadoPorIntentos(ip) {
  const r = intentosFallidos.get(ip);
  if (!r) return false;
  if (Date.now() > r.hasta) { intentosFallidos.delete(ip); return false; }
  return r.n >= 5;
}
function registrarFallo(ip) {
  const r = intentosFallidos.get(ip) || { n: 0, hasta: Date.now() + 15 * 60000 };
  r.n++; intentosFallidos.set(ip, r);
}
const csv = filas => '\uFEFF' + filas.map(f => f.map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\r\n');
const GRADOS = ['1', '2', '3', '4', '5', '6'];
const claveDe = (nombre, escuela, grado, grupo) => `${String(nombre).trim().toLowerCase()}|${String(escuela || '').toLowerCase()}|${grado || ''}|${grupo || ''}`;

function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(registro));
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) { console.log('No pude guardar el registro:', e.message); }
}

function leerCuerpo(req) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function autorizado(req) {
  const t = req.headers['x-admin-token'];
  const v = t && tokens.get(t);
  if (!v || v < Date.now()) { tokens.delete(t); return false; }
  return true;
}
function recalcularPerfiles() {
  const perfiles = {};
  registro.partidas.forEach(p => {
    p.nombres.forEach((n, i) => {
      const e = (p.escuelas || [])[i] || '', g = (p.grados || [])[i] || '', gr = (p.grupos || [])[i] || '';
      const k = claveDe(n, e, g, gr);
      const pf = perfiles[k] || (perfiles[k] = { clave: k, nombre: n, escuela: e, grado: g, grupo: gr, partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
      const gi = p.ganadorIdx !== undefined ? p.ganadorIdx : (p.ganador ? p.nombres.indexOf(p.ganador) : null);
      pf.partidas++;
      pf.rondas += p.puntos[i] || 0;
      if (gi === null || gi < 0) pf.empates++;
      else if (gi === i) pf.victorias++;
      else pf.derrotas++;
    });
  });
  registro.perfiles = perfiles;
  guardar();
}

async function rutaAdmin(req, res, ruta) {
  if (!ADMIN_PASS) return json(res, 503, { error: 'Define la variable ADMIN_PASSWORD en el servidor.' });
  if (ruta === '/api/admin/login' && req.method === 'POST') {
    const ip = req.socket.remoteAddress || 'x';
    if (bloqueadoPorIntentos(ip)) return json(res, 429, { error: 'Demasiados intentos. Espera 15 minutos e inténtalo de nuevo.' });
    const b = await leerCuerpo(req);
    const a = Buffer.from(String(b.password || '')), e = Buffer.from(ADMIN_PASS);
    if (a.length !== e.length || !require('crypto').timingSafeEqual(a, e)) { registrarFallo(ip); return json(res, 401, { error: 'Contraseña incorrecta' }); }
    intentosFallidos.delete(ip);
    const token = require('crypto').randomBytes(24).toString('hex');
    tokens.set(token, Date.now() + 8 * 3600 * 1000);
    return json(res, 200, { token });
  }
  if (!autorizado(req)) return json(res, 401, { error: 'Sesión no válida. Vuelve a entrar.' });
  const b = req.method === 'POST' ? await leerCuerpo(req) : {};
  if (ruta === '/api/admin/exportar') {
    const tipo = new URL(req.url, 'http://x').searchParams.get('tipo');
    let filas;
    if (tipo === 'usuarios') {
      filas = [['Nombre', 'Escuela', 'Grado', 'Grupo', 'Partidas', 'Victorias', 'Derrotas', 'Empates', 'Rondas ganadas']]
        .concat(Object.values(registro.perfiles).map(p => [p.nombre, p.escuela || '', p.grado || '', p.grupo || '', p.partidas, p.victorias, p.derrotas || 0, p.empates || 0, p.rondas || 0]));
    } else if (tipo === 'partidas') {
      filas = [['Fecha', 'Sala', 'Nivel', 'Jugadores', 'Puntos', 'Ganador']]
        .concat(registro.partidas.map(p => [new Date(p.fecha).toLocaleString('es-MX'), p.sala, p.nivel || '', p.nombres.join(' / '), p.puntos.join(' / '), p.ganador || 'Empate']));
    } else return json(res, 400, { error: 'Tipo de exportación no válido' });
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${tipo}.csv"` });
    return res.end(csv(filas));
  }
  if (ruta === '/api/admin/resumen') {
    return json(res, 200, {
      usuarios: Object.values(registro.perfiles).sort((x, y) => (x.grado + x.grupo).localeCompare(y.grado + y.grupo) || y.partidas - x.partidas),
      partidas: registro.partidas.slice(0, 300),
      ajustes: ajustes(),
      salas: salas.size,
      totalPartidas: registro.partidas.length
    });
  }
  if (ruta === '/api/admin/usuario/borrar') {
    delete registro.perfiles[String(b.clave || '')];
    guardar(); return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/usuario/reiniciar') {
    const pf = registro.perfiles[String(b.clave || '')];
    if (pf) Object.assign(pf, { partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
    guardar(); return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/usuario/renombrar') {
    const pf = registro.perfiles[String(b.clave || '')];
    const nuevo = String(b.nuevo || '').trim().slice(0, 16);
    if (!pf || !nuevo) return json(res, 400, { error: 'Datos no válidos' });
    const viejoNombre = pf.nombre;
    delete registro.perfiles[b.clave];
    pf.nombre = nuevo;
    const nueva = claveDe(nuevo, pf.escuela, pf.grado, pf.grupo);
    pf.clave = nueva;
    registro.perfiles[nueva] = pf;
    registro.partidas.forEach(p => {
      p.nombres = p.nombres.map((n, i) => (n === viejoNombre && (p.escuelas || [])[i] === pf.escuela && (p.grados || [])[i] === pf.grado && (p.grupos || [])[i] === pf.grupo) ? nuevo : n);
    });
    guardar(); return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/partida/borrar') {
    const i = Number(b.indice);
    if (!Number.isInteger(i) || i < 0 || i >= registro.partidas.length) return json(res, 400, { error: 'Partida no válida' });
    registro.partidas.splice(i, 1);
    recalcularPerfiles();
    return json(res, 200, { ok: true });
  }
  if (ruta === '/api/admin/ajustes') {
    const a = ajustes();
    const n = k => Math.round(Number(b[k]));
    if (b.rondas !== undefined && n('rondas') >= 1 && n('rondas') <= 50) a.rondas = n('rondas');
    if (b.tiempoMin !== undefined && n('tiempoMin') >= 3) a.tiempoMin = n('tiempoMin');
    if (b.tiempoMax !== undefined && n('tiempoMax') <= 300) a.tiempoMax = n('tiempoMax');
    if (a.tiempoMin > a.tiempoMax) a.tiempoMax = a.tiempoMin;
    if (typeof b.nombresPublicos === 'boolean') a.nombresPublicos = b.nombresPublicos;
    if (b.tiempoDef !== undefined) a.tiempoDef = Math.min(a.tiempoMax, Math.max(a.tiempoMin, n('tiempoDef')));
    guardar(); return json(res, 200, { ok: true, ajustes: a });
  }
  if (ruta === '/api/admin/reiniciarRanking') {
    registro.perfiles = {}; registro.partidas = []; guardar();
    return json(res, 200, { ok: true });
  }
  return json(res, 404, { error: 'No existe' });
}

const server = http.createServer(async (req, res) => {
  const ruta = req.url.split('?')[0];
  if (ruta.startsWith('/api/admin/')) {
    try { return await rutaAdmin(req, res, ruta); }
    catch (e) { console.log('Error en administración:', e.message); return json(res, 500, { error: 'Error interno: ' + e.message }); }
  }
  if (ruta === '/privacidad') {
    try {
      const pagina = fs.readFileSync(path.join(__dirname, 'privacidad.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(pagina);
    } catch (e) { res.writeHead(404); return res.end('Aviso de privacidad no disponible.'); }
  }
  if (ruta === '/admin') {
    try {
      const pagina = fs.readFileSync(path.join(__dirname, 'admin.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(pagina);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<h2>Falta el archivo admin.html</h2><p>Sube admin.html a la misma carpeta que server.js en GitHub y vuelve a publicar.</p>');
    }
  }
  if (ruta === '/api/ranking' || ruta === '/api/grupos') {
    const q = new URL(req.url, 'http://x').searchParams;
    const fg = q.get('grado') || '', fgr = (q.get('grupo') || '').toUpperCase(), fe = (q.get('escuela') || '').toLowerCase();
    const todos = Object.values(registro.perfiles);
    if (ruta === '/api/ranking') {
      const lista = todos
        .filter(p => (!fg || p.grado === fg) && (!fgr || p.grupo === fgr) && (!fe || (p.escuela || '').toLowerCase().includes(fe)))
        .map(p => ({ nombre: ajustes().nombresPublicos ? p.nombre : iniciales(p.nombre), escuela: p.escuela || '', grado: p.grado || '', grupo: p.grupo || '', partidas: p.partidas, victorias: p.victorias, derrotas: p.derrotas || 0, empates: p.empates || 0, rondas: p.rondas || 0 }))
        .sort((a, b) => b.victorias - a.victorias || b.partidas - a.partidas)
        .slice(0, 200);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(JSON.stringify(lista));
    }
    const grupos = {};
    todos.forEach(p => {
      const k = (p.escuela || '-') + '|' + (p.grado || '-') + '|' + (p.grupo || '-');
      const g = grupos[k] || (grupos[k] = { escuela: p.escuela || '', grado: p.grado || '', grupo: p.grupo || '', alumnos: 0, partidas: 0, victorias: 0, rondas: 0 });
      g.alumnos++; g.partidas += p.partidas; g.victorias += p.victorias; g.rondas += p.rondas || 0;
    });
    const lista = Object.values(grupos)
      .filter(g => (!fg || g.grado === fg) && (!fgr || g.grupo === fgr) && (!fe || g.escuela.toLowerCase().includes(fe)))
      .map(g => ({ ...g, pctVictorias: g.partidas ? Math.round(g.victorias / g.partidas * 100) : 0, promedioRondas: g.partidas ? +(g.rondas / g.partidas).toFixed(1) : 0 }))
      .sort((a, b) => (a.escuela + a.grado + a.grupo).localeCompare(b.escuela + b.grado + b.grupo));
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
  if (s.ronda > ajustes().rondas) return finalizar(s, false);
  const p = generar(s.config.ops, s.config.nivel, s.config.formato);
  const LIMITE_MS = s.config.tiempo * 1000;
  s.r = { ans: p.ans, bloq: new Set(), abierta: true, limite: Date.now() + LIMITE_MS };
  const opts = s.config.modo === 'opcion' ? p.opts : null;
  s.jugadores.forEach(j => send(j.ws, { t: 'ronda', n: s.ronda, total: ajustes().rondas, enun: p.q, opts, modo: s.config.modo, problema: p.problema, limite: LIMITE_MS, puntos: puntos(s), nombres: nombres(s) }));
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
  const candidatos = abandono ? s.jugadores.filter(j => j.conectado) : s.jugadores;
  let ganador = null;
  if (candidatos.length === 1) ganador = candidatos[0];
  else if (candidatos.length > 1) {
    const mx = Math.max(...candidatos.map(j => j.puntos));
    const top = candidatos.filter(j => j.puntos === mx);
    if (top.length === 1) ganador = top[0];
  }
  const fecha = new Date().toISOString();
  registro.partidas.unshift({ fecha, sala: s.code, nivel: s.config.nivel, ops: s.config.ops, nombres: nombres(s), escuelas: s.jugadores.map(j => j.escuela || ''), grados: s.jugadores.map(j => j.grado || ''), grupos: s.jugadores.map(j => j.grupo || ''), puntos: puntos(s), ganador: ganador ? ganador.nombre : null, ganadorIdx: ganador ? ganador.idx : null });
  registro.partidas = registro.partidas.slice(0, 500);
  s.jugadores.forEach(j => {
    const clave = claveDe(j.nombre, j.escuela, j.grado, j.grupo);
    const perfil = registro.perfiles[clave] || (registro.perfiles[clave] = { clave, nombre: j.nombre, escuela: j.escuela || '', grado: j.grado || '', grupo: j.grupo || '', partidas: 0, victorias: 0, derrotas: 0, empates: 0, rondas: 0 });
    perfil.nombre = j.nombre;
    perfil.partidas++;
    perfil.rondas += j.puntos;
    if (ganador === null) perfil.empates = (perfil.empates || 0) + 1;
    else if (ganador === j) perfil.victorias++;
    else perfil.derrotas = (perfil.derrotas || 0) + 1;
  });
  guardar();
  s.revancha = new Set();
  s.jugadores.forEach(j => send(j.ws, { t: 'fin', ganador: ganador ? ganador.idx : null, nombres: nombres(s), puntos: puntos(s), abandono }));
}

function sinRespuestasPendientes(s) {
  return s.jugadores.filter(x => x.conectado && !s.r.bloq.has(x.idx)).length === 0;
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
      if (!isNaN(t)) s.config.tiempo = Math.min(ajustes().tiempoMax, Math.max(ajustes().tiempoMin, t));
      difundirSala(s);
    }
    return;
  }
  if (m.t === 'start') {
    if (s.estado === 'espera' && s.host === j && s.jugadores.length >= 2) { difundirSala(s); iniciar(s); }
    return;
  }
  if (m.t === 'again') {
    if (s.estado !== 'fin' || s.jugadores.length < 2) return;
    const primera = s.revancha.size === 0;
    s.revancha.add(j.idx);
    if (primera) s.jugadores.filter(x => x !== j).forEach(x => send(x.ws, { t: 'invita', nombre: j.nombre }));
    if (s.revancha.size === s.jugadores.length) {
      s.revancha = new Set();
      iniciar(s);
    } else {
      s.jugadores.forEach(x => send(x.ws, { t: 'revancha', listos: s.revancha.size, yo: s.revancha.has(x.idx) }));
    }
    return;
  }
  if (m.t === 'resp' && s.estado === 'juego' && s.r && s.r.abierta && !s.r.bloq.has(j.idx)) {
    if (String(m.val).trim() === s.r.ans) return cerrarRonda(s, j);
    s.r.bloq.add(j.idx);
    send(j.ws, { t: 'fallo' });
    if (sinRespuestasPendientes(s)) cerrarRonda(s, null);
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
      const escuela = String(m.escuela || '').trim().replace(/\s+/g, ' ').slice(0, 40);
      if (!escuela) return send(ws, { t: 'err', msg: 'Escribe el nombre de tu escuela.' });
      if (m.consentimiento !== true) return send(ws, { t: 'err', msg: 'Se necesita la autorización de padre, madre o tutor. Marca la casilla.' });
      const grado = String(m.grado || '');
      const grupo = String(m.grupo || '').trim().toUpperCase().replace(/[^A-Z0-9Ñ]/g, '').slice(0, 3);
      if (!GRADOS.includes(grado) || !grupo) return send(ws, { t: 'err', msg: 'Elige tu grado y escribe tu grupo.' });
      s = salas.get(code);
      if (!s) {
        s = { code, jugadores: [], estado: 'espera', host: null, revancha: new Set(), config: { ops: [...OPS], nivel: 'pr1', modo: 'opcion', tiempo: ajustes().tiempoDef, formato: 'cuentas' }, ronda: 0, r: null, timer: null };
        salas.set(code, s);
      }
      if (s.estado !== 'espera') return send(ws, { t: 'err', msg: 'Esa partida ya empezó. Usa otro código.' });
      if (s.jugadores.length >= 4) return send(ws, { t: 'err', msg: 'La sala ya está llena (máximo 4 jugadores).' });
      j = { ws, idx: s.jugadores.length, nombre: String(m.nombre || 'Jugador').trim().slice(0, 16) || 'Jugador', escuela, grado, grupo, conectado: true, puntos: 0 };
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
      const conectados = s.jugadores.filter(x => x.conectado);
      s.jugadores.forEach(x => send(x.ws, { t: 'salio', nombre: j.nombre }));
      if (conectados.length < 2) finalizar(s, true);
      else if (s.r && s.r.abierta && sinRespuestasPendientes(s)) cerrarRonda(s, null);
    }
    if (!s.jugadores.some(x => x.conectado)) salas.delete(s.code);
  });
});

const salas = new Map();
server.listen(PORT, () => console.log(`Duelo Matemático en http://localhost:${PORT}`));
