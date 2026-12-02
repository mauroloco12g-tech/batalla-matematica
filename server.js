const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'datos');
const DATA_FILE = path.join(DATA_DIR, 'registro.json');
const FORMATOS = ['cuentas', 'problemas', 'mixto'];
const ADMIN_PASS = process.env.ADMIN_PASSWORD || '';

const AJUSTES_DEF = { rondas: 10, tiempoMin: 5, tiempoMax: 60, tiempoDef: 15, apoyoPct: 60, apoyoMin: 5, dominioPct: 80, dominioMin: 10 };
let registro = { version: 2, secreto: '', escuelas: [], grupos: [], cuentas: [], partidas: [], legado: [], ajustes: {} };
try { Object.assign(registro, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
registro.ajustes = { ...AJUSTES_DEF, ...(registro.ajustes || {}) };
const ajustes = () => registro.ajustes;
if (!registro.secreto) registro.secreto = crypto.randomBytes(32).toString('hex');
// Migración: las partidas antiguas (sin cuentas) se archivan y ya no cuentan en las estadísticas
if (registro.partidas.some(p => p.nombres)) {
  registro.legado = (registro.legado || []).concat(registro.partidas.filter(p => p.nombres));
  registro.partidas = registro.partidas.filter(p => !p.nombres);
}
delete registro.perfiles;

function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(registro));
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) { console.log('No pude guardar el registro:', e.message); }
}
guardar();

// ---------- Utilidades ----------
const nuevoId = () => crypto.randomBytes(6).toString('hex');
const limpio = (t, max) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, max);
function leerCuerpo(req, max = 1e6) {
  return new Promise(resolve => {
    let d = '';
    req.on('data', c => { d += c; if (d.length > max) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch (e) { resolve({}); } });
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
const igual = (a, b) => {
  const h = x => crypto.createHash('sha256').update(String(x)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};

// ---------- Contraseñas, códigos y sesiones ----------
const ALFA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin 0/O, 1/I/L para que los niños no se confundan
function nuevaClave(n) { let s = ''; for (let i = 0; i < n; i++) s += ALFA[crypto.randomInt(ALFA.length)]; return s; }
const hashClave = (clave, salt) => crypto.scryptSync(String(clave), salt, 32, { N: 4096 }).toString('hex');
function ponerClave(c, clave) { c.salt = crypto.randomBytes(8).toString('hex'); c.hash = hashClave(clave, c.salt); }
function claveOk(c, clave) {
  const a = Buffer.from(hashClave(clave, c.salt), 'hex'), b = Buffer.from(c.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const GENERAL = { id: 'general', rol: 'general', nombre: 'Administrador general', usuario: 'admin' };
function firmar(payload) {
  const d = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return d + '.' + crypto.createHmac('sha256', registro.secreto).update(d).digest('base64url');
}
function usuarioDe(tok) {
  if (!tok || typeof tok !== 'string') return null;
  const [d, s] = tok.split('.');
  if (!d || !s) return null;
  const e = crypto.createHmac('sha256', registro.secreto).update(d).digest('base64url');
  if (s.length !== e.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(e))) return null;
  let p; try { p = JSON.parse(Buffer.from(d, 'base64url').toString()); } catch (e2) { return null; }
  if (!p.exp || p.exp < Date.now()) return null;
  if (p.rol === 'general') return ADMIN_PASS ? GENERAL : null;
  const c = registro.cuentas.find(x => x.id === p.id);
  return c && c.activo !== false ? c : null;
}
const intentos = new Map();
const estaBloqueado = k => { const x = intentos.get(k); return !!x && x.hasta > Date.now(); };
function registrarFallo(k) {
  const x = intentos.get(k) || { n: 0, hasta: 0 };
  if (++x.n >= 5) { x.hasta = Date.now() + 60000; x.n = 0; }
  intentos.set(k, x);
}

async function rutaLogin(req, res) {
  const b = await leerCuerpo(req);
  const usuario = limpio(b.usuario, 40).toLowerCase();
  const clave = String(b.clave || '').slice(0, 100);
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const k = ip + '|' + usuario;
  if (estaBloqueado(k)) return json(res, 429, { error: 'Demasiados intentos. Espera un minuto.' });
  let u = null;
  if (usuario === 'admin') {
    if (!ADMIN_PASS) return json(res, 503, { error: 'Define la variable ADMIN_PASSWORD en el servidor.' });
    if (igual(clave, ADMIN_PASS)) u = GENERAL;
  } else {
    const c = registro.cuentas.find(x => x.usuario === usuario && x.activo !== false);
    if (c && claveOk(c, c.rol === 'alumno' ? clave.trim().toUpperCase() : clave)) u = c;
  }
  if (!u) { registrarFallo(k); return json(res, 401, { error: 'Usuario o código incorrecto.' }); }
  intentos.delete(k);
  const dias = u.rol === 'alumno' ? 7 : 1;
  json(res, 200, { token: firmar({ id: u.id, rol: u.rol, exp: Date.now() + dias * 864e5 }), rol: u.rol, nombre: u.nombre });
}

// ---------- Cuentas, alcance por rol ----------
const escuelasDe = u => u.rol === 'general' ? registro.escuelas.map(e => e.id) : u.rol === 'admin' ? (u.escuelaIds || []) : [u.escuelaId];
function gruposDe(u) {
  if (u.rol === 'maestro') return registro.grupos.filter(g => g.maestroId === u.id);
  const es = escuelasDe(u);
  return registro.grupos.filter(g => es.includes(g.escuelaId));
}
function alumnosDe(u) {
  const gs = new Set(gruposDe(u).map(g => g.id));
  return registro.cuentas.filter(c => c.rol === 'alumno' && gs.has(c.grupoId));
}
function nombreCorto(n) {
  const w = limpio(n, 60).split(' ');
  return w.length > 1 ? w[0] + ' ' + w[w.length - 1][0].toUpperCase() + '.' : w[0];
}
const slug = t => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
function usuarioUnico(nombre, rol) {
  const w = slug(nombre).split(/\s+/).filter(Boolean);
  const base = (w.length > 1 ? w[0] + '.' + w[w.length - 1] : (w[0] || rol)).slice(0, 20);
  let u = base, i = 2;
  while (u === 'admin' || registro.cuentas.some(c => c.usuario === u)) u = base + (i++);
  return u;
}
function crearCuenta(rol, nombre, extra) {
  const clave = nuevaClave(rol === 'alumno' ? 6 : 8);
  const c = { id: nuevoId(), rol, nombre, usuario: usuarioUnico(nombre, rol), activo: true, creada: new Date().toISOString(), ...extra };
  if (rol === 'alumno') c.corto = nombreCorto(nombre);
  ponerClave(c, clave);
  registro.cuentas.push(c);
  return { cuenta: c, clave };
}
const credencial = (c, clave) => ({ nombre: c.nombre, usuario: c.usuario, clave, rol: c.rol, grupoId: c.grupoId || null });

// ---------- Estadísticas (se calculan desde el historial de partidas) ----------
const nomNivel = k => (NIVELES[k] || {}).nom || k;
function estadisticas() {
  const S = {}, aj = ajustes();
  for (let i = registro.partidas.length - 1; i >= 0; i--) { // de la más antigua a la más reciente
    const p = registro.partidas[i];
    p.jugadores.forEach(j => {
      if (!j.id) return;
      const s = S[j.id] || (S[j.id] = { partidas: 0, victorias: 0, derrotas: 0, empates: 0, aciertos: 0, errores: 0, ops: {} });
      s.partidas++;
      if (!p.ganadorId) s.empates++; else if (p.ganadorId === j.id) s.victorias++; else s.derrotas++;
      for (const op in (j.det || {})) {
        const d = j.det[op], k = op + '|' + p.nivel;
        const o = s.ops[k] || (s.ops[k] = { op, nivel: p.nivel, a: 0, e: 0, inicio: p.fecha, dominio: null, ultima: p.fecha });
        o.a += d.a; o.e += d.e; o.ultima = p.fecha;
        s.aciertos += d.a; s.errores += d.e;
        const n = o.a + o.e;
        if (!o.dominio && n >= aj.dominioMin && o.a / n * 100 >= aj.dominioPct) o.dominio = p.fecha;
      }
    });
  }
  return S;
}
function filaAlumno(c, S) {
  const s = S[c.id] || { partidas: 0, victorias: 0, derrotas: 0, empates: 0, aciertos: 0, errores: 0 };
  const n = s.aciertos + s.errores;
  return { id: c.id, usuario: c.usuario, nombre: c.nombre, grupoId: c.grupoId, activo: c.activo !== false,
    partidas: s.partidas, victorias: s.victorias, derrotas: s.derrotas, empates: s.empates,
    aciertos: s.aciertos, errores: s.errores, pct: n ? Math.round(s.aciertos / n * 100) : null };
}
function filasApoyo(alumnos, S, pct, min) {
  const out = [];
  alumnos.forEach(c => {
    const s = S[c.id]; if (!s) return;
    const por = {};
    Object.values(s.ops).forEach(o => {
      const p = por[o.op] || (por[o.op] = { a: 0, e: 0, ultima: '' });
      p.a += o.a; p.e += o.e; if (o.ultima > p.ultima) p.ultima = o.ultima;
    });
    for (const op in por) {
      const n = por[op].a + por[op].e, pc = Math.round(por[op].a / n * 100);
      if (n >= min && pc < pct) out.push({ id: c.id, nombre: c.nombre, grupoId: c.grupoId, op, intentos: n, aciertos: por[op].a, pct: pc, ultima: por[op].ultima });
    }
  });
  return out.sort((x, y) => x.pct - y.pct);
}
const detalleOps = s => Object.values((s && s.ops) || {}).map(o => ({ op: o.op, nivel: o.nivel, nivelNom: nomNivel(o.nivel), intentos: o.a + o.e, aciertos: o.a, pct: Math.round(o.a / (o.a + o.e) * 100), inicio: o.inicio, dominio: o.dominio, ultima: o.ultima }))
  .sort((x, y) => x.op.localeCompare(y.op) || x.nivel.localeCompare(y.nivel));

// ---------- Panel de maestros y administradores ----------
async function rutaPanel(req, res, ruta, qs) {
  const u = usuarioDe(req.headers['x-token']);
  if (!u || u.rol === 'alumno') return json(res, 401, { error: 'Sesión no válida. Vuelve a entrar.' });
  const b = req.method === 'POST' ? await leerCuerpo(req, ruta === '/api/panel/restaurar' ? 30e6 : 1e6) : {};
  const gen = u.rol === 'general', adm = u.rol === 'admin';
  const misEsc = escuelasDe(u);
  const ok = (extra) => json(res, 200, { ok: true, ...(extra || {}) });
  const mal = (msg, code) => json(res, code || 400, { error: msg });
  const grupo = id => gruposDe(u).find(g => g.id === id);
  const alumno = id => alumnosDe(u).find(c => c.id === id);
  const maestro = id => {
    if (u.rol === 'maestro') return null;
    const m = registro.cuentas.find(c => c.id === id && c.rol === 'maestro');
    return m && misEsc.includes(m.escuelaId) ? m : null;
  };
  const objetivo = id => {
    const c = registro.cuentas.find(x => x.id === id);
    if (!c) return null;
    if (c.rol === 'alumno') return alumno(id) || null;
    if (c.rol === 'maestro') return maestro(id);
    return gen ? c : null;
  };
  const nombreEscuela = id => (registro.escuelas.find(e => e.id === id) || {}).nombre || '';

  if (ruta === '/api/panel/resumen') {
    const S = estadisticas();
    const nom = id => (registro.cuentas.find(c => c.id === id) || {}).nombre || '';
    const maestros = (gen || adm) ? registro.cuentas.filter(c => c.rol === 'maestro' && misEsc.includes(c.escuelaId)) : [];
    return json(res, 200, {
      yo: { id: u.id, rol: u.rol, nombre: u.nombre, usuario: u.usuario },
      escuelas: registro.escuelas.filter(e => misEsc.includes(e.id)),
      grupos: gruposDe(u).map(g => ({ id: g.id, nombre: g.nombre, escuelaId: g.escuelaId, maestroId: g.maestroId || null, maestro: nom(g.maestroId) })),
      maestros: maestros.map(m => ({ id: m.id, usuario: m.usuario, nombre: m.nombre, escuelaId: m.escuelaId, activo: m.activo !== false })),
      admins: gen ? registro.cuentas.filter(c => c.rol === 'admin').map(a => ({ id: a.id, usuario: a.usuario, nombre: a.nombre, escuelaIds: a.escuelaIds || [], activo: a.activo !== false })) : [],
      alumnos: alumnosDe(u).map(c => filaAlumno(c, S)),
      ajustes: ajustes(), salas: salas.size, totalPartidas: registro.partidas.length
    });
  }

  if (ruta === '/api/panel/alumno') {
    const c = alumno(qs.get('id'));
    if (!c) return mal('Alumno no encontrado', 404);
    const S = estadisticas();
    const partidas = registro.partidas.filter(p => p.jugadores.some(j => j.id === c.id)).slice(0, 60).map(p => {
      const yo = p.jugadores.find(j => j.id === c.id);
      return { fecha: p.fecha, nivel: nomNivel(p.nivel), ops: p.ops, puntos: yo.puntos, rivales: p.jugadores.filter(j => j.id !== c.id).map(j => j.nombre),
        resultado: !p.ganadorId ? 'Empate' : p.ganadorId === c.id ? 'Victoria' : 'Derrota',
        aciertos: Object.values(yo.det || {}).reduce((t, d) => t + d.a, 0), errores: Object.values(yo.det || {}).reduce((t, d) => t + d.e, 0) };
    });
    return json(res, 200, { alumno: filaAlumno(c, S), ops: detalleOps(S[c.id]), partidas });
  }

  if (ruta === '/api/panel/apoyo' || ruta === '/api/panel/reporte') {
    const gid = qs.get('grupoId') || '', aid = qs.get('alumnoId') || '';
    if (gid && !grupo(gid)) return mal('Grupo no válido', 404);
    let alumnos = alumnosDe(u).filter(c => (!gid || c.grupoId === gid) && (!aid || c.id === aid));
    const S = estadisticas(), aj = ajustes();
    const pct = Math.min(100, Math.max(1, +qs.get('pct') || aj.apoyoPct));
    const min = Math.min(100, Math.max(1, +qs.get('min') || aj.apoyoMin));
    const apoyo = filasApoyo(alumnos, S, pct, min);
    if (ruta === '/api/panel/apoyo') return json(res, 200, { apoyo, pct, min });
    const gs = gruposDe(u);
    const gNom = id => (gs.find(g => g.id === id) || {}).nombre || '';
    const gEsc = id => nombreEscuela((gs.find(g => g.id === id) || {}).escuelaId);
    const gMae = id => (gs.find(g => g.id === id) || {}).maestroId;
    return json(res, 200, {
      generado: new Date().toISOString(), pct, min, dominioPct: aj.dominioPct, dominioMin: aj.dominioMin,
      alumnos: alumnos.map(c => ({ ...filaAlumno(c, S), grupo: gNom(c.grupoId), escuela: gEsc(c.grupoId), maestro: ((registro.cuentas.find(m => m.id === gMae(c.grupoId))) || {}).nombre || '' })),
      detalle: alumnos.flatMap(c => detalleOps(S[c.id]).map(o => ({ alumno: c.nombre, grupo: gNom(c.grupoId), ...o }))),
      apoyo: apoyo.map(a => ({ ...a, grupo: gNom(a.grupoId) }))
    });
  }

  if (ruta === '/api/panel/partidas') {
    const ids = gen ? null : new Set(alumnosDe(u).map(c => c.id));
    const lista = registro.partidas.filter(p => !ids || p.jugadores.some(j => ids.has(j.id))).slice(0, 200).map(p => {
      const nm = j => { const c = registro.cuentas.find(x => x.id === j.id); return (!ids || ids.has(j.id)) && c ? c.nombre : j.nombre; };
      const g = p.jugadores.find(j => j.id === p.ganadorId);
      return { id: p.id, fecha: p.fecha, sala: p.sala, nivel: nomNivel(p.nivel), jugadores: p.jugadores.map(j => ({ nombre: nm(j), puntos: j.puntos })), ganador: g ? nm(g) : null };
    });
    return json(res, 200, { partidas: lista });
  }

  // --- Escuelas y administradores escolares (solo administrador general) ---
  if (ruta === '/api/panel/escuela/crear') {
    if (!gen) return mal('Solo el administrador general puede crear escuelas.', 403);
    const nombre = limpio(b.nombre, 60);
    if (!nombre) return mal('Escribe el nombre de la escuela.');
    registro.escuelas.push({ id: nuevoId(), nombre }); guardar(); return ok();
  }
  if (ruta === '/api/panel/escuela/borrar') {
    if (!gen) return mal('No permitido.', 403);
    const usada = registro.grupos.some(g => g.escuelaId === b.id) || registro.cuentas.some(c => c.escuelaId === b.id || (c.escuelaIds || []).includes(b.id));
    if (usada) return mal('Esa escuela aún tiene grupos o cuentas. Bórralos primero.');
    registro.escuelas = registro.escuelas.filter(e => e.id !== b.id); guardar(); return ok();
  }

  // --- Cuentas de adultos ---
  if (ruta === '/api/panel/cuenta/crear') {
    const nombre = limpio(b.nombre, 60);
    if (!nombre) return mal('Escribe el nombre.');
    if (b.rol === 'admin') {
      if (!gen) return mal('Solo el administrador general crea administradores escolares.', 403);
      const ids = (Array.isArray(b.escuelaIds) ? b.escuelaIds : []).filter(id => registro.escuelas.some(e => e.id === id));
      if (!ids.length) return mal('Elige al menos una escuela.');
      const r = crearCuenta('admin', nombre, { escuelaIds: ids }); guardar();
      return ok({ credenciales: [credencial(r.cuenta, r.clave)] });
    }
    if (b.rol === 'maestro') {
      if (u.rol === 'maestro') return mal('No permitido.', 403);
      if (!misEsc.includes(b.escuelaId)) return mal('Elige una escuela válida.');
      const r = crearCuenta('maestro', nombre, { escuelaId: b.escuelaId }); guardar();
      return ok({ credenciales: [credencial(r.cuenta, r.clave)] });
    }
    return mal('Rol no válido.');
  }
  if (ruta === '/api/panel/miclave') {
    if (gen) return mal('La contraseña del administrador general se cambia en la variable ADMIN_PASSWORD del servidor.');
    const nueva = String(b.nueva || '');
    if (!claveOk(u, String(b.actual || ''))) return mal('La contraseña actual no es correcta.');
    if (nueva.length < 8) return mal('La nueva contraseña debe tener al menos 8 caracteres.');
    ponerClave(u, nueva); guardar(); return ok();
  }

  // --- Grupos ---
  if (ruta === '/api/panel/grupo/crear') {
    const nombre = limpio(b.nombre, 40);
    if (!nombre) return mal('Escribe el nombre del grupo.');
    let escuelaId, maestroId = null;
    if (u.rol === 'maestro') { escuelaId = u.escuelaId; maestroId = u.id; }
    else {
      escuelaId = b.escuelaId;
      if (!misEsc.includes(escuelaId)) return mal('Elige una escuela válida.');
      if (b.maestroId) { const m = maestro(b.maestroId); if (!m || m.escuelaId !== escuelaId) return mal('Ese maestro no es de esa escuela.'); maestroId = m.id; }
    }
    registro.grupos.push({ id: nuevoId(), nombre, escuelaId, maestroId }); guardar(); return ok();
  }
  if (ruta === '/api/panel/grupo/asignar') {
    const g = grupo(b.id); if (!g || u.rol === 'maestro') return mal('No permitido.', 403);
    if (b.maestroId) { const m = maestro(b.maestroId); if (!m || m.escuelaId !== g.escuelaId) return mal('Ese maestro no es de esa escuela.'); g.maestroId = m.id; }
    else g.maestroId = null;
    guardar(); return ok();
  }
  if (ruta === '/api/panel/grupo/borrar') {
    const g = grupo(b.id); if (!g) return mal('Grupo no encontrado', 404);
    if (registro.cuentas.some(c => c.grupoId === g.id)) return mal('El grupo aún tiene alumnos. Muévelos o bórralos primero.');
    registro.grupos = registro.grupos.filter(x => x.id !== g.id); guardar(); return ok();
  }

  // --- Alumnos ---
  if (ruta === '/api/panel/alumno/crear') {
    const g = grupo(b.grupoId), nombre = limpio(b.nombre, 60);
    if (!g) return mal('Elige un grupo.'); if (!nombre) return mal('Escribe el nombre del alumno.');
    const r = crearCuenta('alumno', nombre, { grupoId: g.id }); guardar();
    return ok({ credenciales: [credencial(r.cuenta, r.clave)] });
  }
  if (ruta === '/api/panel/alumno/importar') {
    const g = grupo(b.grupoId); if (!g) return mal('Elige un grupo.');
    const nombres = [...new Set((Array.isArray(b.nombres) ? b.nombres : []).map(n => limpio(n, 60)).filter(Boolean))].slice(0, 200);
    if (!nombres.length) return mal('No encontré nombres en el archivo.');
    const creds = nombres.map(n => { const r = crearCuenta('alumno', n, { grupoId: g.id }); return credencial(r.cuenta, r.clave); });
    guardar(); return ok({ credenciales: creds });
  }
  if (ruta === '/api/panel/alumno/mover') {
    const c = alumno(b.id), g = grupo(b.grupoId);
    if (!c || !g) return mal('Datos no válidos.');
    c.grupoId = g.id; guardar(); return ok();
  }

  // --- Acciones sobre cuentas (alumno, maestro o admin según permisos) ---
  if (ruta === '/api/panel/cuenta/reiniciarClave') {
    const c = objetivo(b.id); if (!c) return mal('Cuenta no encontrada', 404);
    const clave = nuevaClave(c.rol === 'alumno' ? 6 : 8); ponerClave(c, clave); guardar();
    return ok({ credenciales: [credencial(c, clave)] });
  }
  if (ruta === '/api/panel/cuenta/activar') {
    const c = objetivo(b.id); if (!c) return mal('Cuenta no encontrada', 404);
    c.activo = !!b.activo; guardar(); return ok();
  }
  if (ruta === '/api/panel/cuenta/renombrar') {
    const c = objetivo(b.id), nombre = limpio(b.nombre, 60);
    if (!c || !nombre) return mal('Datos no válidos.');
    c.nombre = nombre; if (c.rol === 'alumno') c.corto = nombreCorto(nombre);
    guardar(); return ok();
  }
  if (ruta === '/api/panel/cuenta/borrar') {
    const c = objetivo(b.id); if (!c) return mal('Cuenta no encontrada', 404);
    if (c.rol === 'maestro' && registro.grupos.some(g => g.maestroId === c.id)) return mal('Ese maestro aún tiene grupos asignados. Reasígnalos primero.');
    registro.cuentas = registro.cuentas.filter(x => x.id !== c.id); guardar(); return ok();
  }

  // --- Solo administrador general ---
  if (gen && ruta === '/api/panel/ajustes') {
    const a = ajustes();
    const n = k => Math.round(Number(b[k]));
    const en = (k, lo, hi) => b[k] !== undefined && n(k) >= lo && n(k) <= hi;
    if (en('rondas', 1, 50)) a.rondas = n('rondas');
    if (b.tiempoMin !== undefined && n('tiempoMin') >= 3) a.tiempoMin = n('tiempoMin');
    if (b.tiempoMax !== undefined && n('tiempoMax') <= 300) a.tiempoMax = n('tiempoMax');
    if (a.tiempoMin > a.tiempoMax) a.tiempoMax = a.tiempoMin;
    if (b.tiempoDef !== undefined) a.tiempoDef = Math.min(a.tiempoMax, Math.max(a.tiempoMin, n('tiempoDef')));
    if (en('apoyoPct', 1, 100)) a.apoyoPct = n('apoyoPct');
    if (en('apoyoMin', 1, 100)) a.apoyoMin = n('apoyoMin');
    if (en('dominioPct', 1, 100)) a.dominioPct = n('dominioPct');
    if (en('dominioMin', 1, 100)) a.dominioMin = n('dominioMin');
    guardar(); return ok({ ajustes: a });
  }
  if (gen && ruta === '/api/panel/partida/borrar') {
    const i = registro.partidas.findIndex(p => p.id === b.id);
    if (i < 0) return mal('Partida no encontrada', 404);
    registro.partidas.splice(i, 1); guardar(); return ok();
  }
  if (gen && ruta === '/api/panel/reiniciarRanking') { registro.partidas = []; guardar(); return ok(); }
  if (gen && ruta === '/api/panel/respaldo') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="respaldo-duelo-matematico.json"' });
    return res.end(JSON.stringify(registro));
  }
  if (gen && ruta === '/api/panel/restaurar') {
    const r = b.registro;
    if (!r || !Array.isArray(r.cuentas) || !Array.isArray(r.partidas) || !Array.isArray(r.escuelas) || !Array.isArray(r.grupos)) return mal('El archivo no es un respaldo válido.');
    registro = { version: 2, secreto: r.secreto || registro.secreto, escuelas: r.escuelas, grupos: r.grupos, cuentas: r.cuentas, partidas: r.partidas, legado: r.legado || [], ajustes: { ...AJUSTES_DEF, ...(r.ajustes || {}) } };
    guardar(); return ok();
  }
  return mal('No existe o no tienes permiso.', 404);
}

const server = http.createServer(async (req, res) => {
  const [ruta, query] = req.url.split('?');
  const qs = new URLSearchParams(query || '');
  try {
    if (ruta === '/api/login' && req.method === 'POST') return await rutaLogin(req, res);
    if (ruta.startsWith('/api/panel/')) return await rutaPanel(req, res, ruta, qs);
  } catch (e) { console.log('Error:', e.message); return json(res, 500, { error: 'Error interno: ' + e.message }); }
  if (ruta === '/api/yo') {
    const u = usuarioDe(req.headers['x-token']);
    return u ? json(res, 200, { nombre: u.nombre, rol: u.rol }) : json(res, 401, { error: 'Sesión no válida' });
  }
  if (ruta === '/api/ranking') { // solo compañeros del mismo grupo
    const u = usuarioDe(req.headers['x-token']);
    if (!u || u.rol !== 'alumno') return json(res, 401, { error: 'Inicia sesión' });
    const S = estadisticas();
    const lista = registro.cuentas.filter(c => c.rol === 'alumno' && c.grupoId === u.grupoId && S[c.id])
      .map(c => { const s = S[c.id], n = s.aciertos + s.errores; return { nombre: c.corto || c.nombre, yo: c.id === u.id, partidas: s.partidas, victorias: s.victorias, derrotas: s.derrotas, empates: s.empates, pct: n ? Math.round(s.aciertos / n * 100) : 0 }; })
      .sort((a, b) => b.victorias - a.victorias || b.partidas - a.partidas).slice(0, 20);
    return json(res, 200, lista);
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
  if (ruta === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(HTML); }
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
  return { q, ans: String(ans), op, opts: [...set].map(String).sort(() => Math.random() - 0.5), problema: esProblema };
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
  s.jugadores.forEach(j => { j.puntos = 0; j.det = {}; });
  s.jugadores.forEach(j => send(j.ws, { t: 'inicio' }));
  setTimeout(() => nuevaRonda(s), 1500);
}

function nuevaRonda(s) {
  if (s.estado !== 'juego') return;
  s.ronda++;
  if (s.ronda > ajustes().rondas) return finalizar(s, false);
  const p = generar(s.config.ops, s.config.nivel, s.config.formato);
  const LIMITE_MS = s.config.tiempo * 1000;
  s.r = { ans: p.ans, op: p.op, bloq: new Set(), abierta: true, limite: Date.now() + LIMITE_MS };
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
  if (s.jugadores.some(j => Object.keys(j.det).length)) { // solo se registran partidas donde hubo respuestas
    registro.partidas.unshift({
      id: nuevoId(), fecha: new Date().toISOString(), sala: s.code, nivel: s.config.nivel, ops: s.config.ops, formato: s.config.formato,
      jugadores: s.jugadores.map(j => ({ id: j.cuentaId, nombre: j.nombre, puntos: j.puntos, det: j.det })),
      ganadorId: ganador ? ganador.cuentaId : null
    });
    registro.partidas = registro.partidas.slice(0, 10000);
    guardar();
  }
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
    const d = j.det[s.r.op] || (j.det[s.r.op] = { a: 0, e: 0 });
    if (String(m.val).trim() === s.r.ans) { d.a++; return cerrarRonda(s, j); }
    d.e++;
    s.r.bloq.add(j.idx);
    send(j.ws, { t: 'fallo' });
    if (sinRespuestasPendientes(s)) cerrarRonda(s, null);
  }
}

const salas = new Map();
const enPartida = new Set(); // cuentas con una sesión de juego abierta

wss.on('connection', ws => {
  let s = null, j = null;
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'join' && !j) {
      const cuenta = usuarioDe(m.token);
      if (!cuenta || cuenta.rol !== 'alumno') return send(ws, { t: 'err', auth: true, msg: 'Tu sesión terminó. Inicia sesión otra vez.' });
      if (enPartida.has(cuenta.id)) return send(ws, { t: 'err', msg: 'Esta cuenta ya está jugando en otro dispositivo.' });
      const grupoC = registro.grupos.find(g => g.id === cuenta.grupoId);
      const escuelaId = grupoC ? grupoC.escuelaId : null;
      const code = String(m.sala || '').toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12);
      if (!code) return send(ws, { t: 'err', msg: 'Escribe el código de la sala.' });
      let sala = salas.get(code);
      if (sala && sala.escuelaId !== escuelaId) return send(ws, { t: 'err', msg: 'Esa sala no existe. Revisa el código.' });
      if (!sala) {
        sala = { code, escuelaId, jugadores: [], estado: 'espera', host: null, revancha: new Set(), config: { ops: [...OPS], nivel: 'pr1', modo: 'opcion', tiempo: ajustes().tiempoDef, formato: 'cuentas' }, ronda: 0, r: null, timer: null };
        salas.set(code, sala);
      }
      if (sala.estado !== 'espera') return send(ws, { t: 'err', msg: 'Esa partida ya empezó. Usa otro código.' });
      if (sala.jugadores.length >= 4) return send(ws, { t: 'err', msg: 'La sala ya está llena (máximo 4 jugadores).' });
      s = sala;
      j = { ws, idx: s.jugadores.length, cuentaId: cuenta.id, nombre: cuenta.corto || cuenta.nombre, conectado: true, puntos: 0, det: {} };
      enPartida.add(cuenta.id);
      s.jugadores.push(j);
      if (!s.host) s.host = j;
      difundirSala(s);
    } else if (j && s) {
      manejar(s, j, m);
    }
  });
  ws.on('close', () => {
    if (!s || !j) return;
    enPartida.delete(j.cuentaId);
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

server.listen(PORT, () => console.log(`Duelo Matemático en http://localhost:${PORT}`));
