// ── Colocaciones — ciclo de vida de cada servicio que SOFIA busca colocar ────
// Un "servicio colocado" = una orden a la que ya se le asignó proveedor.
// Aquí vive todo lo que SOFIA hace por folio: a quién contactó, en qué ola,
// quién respondió y cuánto tardó, las ofertas, el ganador y el seguimiento
// de la unidad. De aquí salen el ranking de proveedores, la recomendación de
// a quién asignar y los KPIs diarios.
//
// Persistencia: data/sofia-operacion.json (archivo escrito en runtime, vive
// en el volumen de Railway). Es un solo proceso, así que basta con un caché
// en memoria + guardado con debounce.
const fs = require('fs');
const path = require('path');
const rutasProveedor = require('./rutasProveedor');

const DATA_DIR = path.join(__dirname, '../../data');
const FILE = path.join(DATA_DIR, 'sofia-operacion.json');

let db = { colocaciones: {}, sugerencias: [], kpi: {}, disponibilidades: [], flotaNegociada: [] };
try {
  if (fs.existsSync(FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
} catch (e) { console.error('[colocaciones] No se pudo leer el archivo, se arranca vacío:', e.message); }

// Síncrona e inmediata (sin debounce) — mismo criterio que outboundRateLimit.js,
// incidentesNOA.js y contactos.js (corregidos tras el incidente del
// 30-oct-2026): un debounce aquí pierde el cambio si el proceso se reinicia
// justo después de marcar una disponibilidad como "recordada"/"vencida", un
// hito de un folio, o cualquier otro estado — y este archivo es el más
// central de todos (colocaciones, disponibilidades, ofertas), así que es
// justo donde menos se puede dar el lujo de perder una escritura. Se
// mantiene el patrón atómico .tmp + rename.
function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(db, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[colocaciones] Error guardando:', e.message); }
}

const tel10 = t => String(t || '').replace(/\D/g, '').slice(-10);
const ahora = () => new Date().toISOString();

// Fecha calendario en hora de Monterrey → 'YYYY-MM-DD'
function fechaMTY(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(d)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// ── Alta / consulta ─────────────────────────────────────────────────────────
function crear({ folio, origen, destino, tipo_unidad, fecha_carga, empresa, urgente, exigencia_calidad, pendientes, peso_toneladas, tipo_carga, descripcion_carga }) {
  if (!folio) return null;
  if (db.colocaciones[folio]) return db.colocaciones[folio]; // idempotente
  db.colocaciones[folio] = {
    folio, origen: origen || '', destino: destino || '', tipo_unidad: tipo_unidad || '', fecha_carga: fecha_carga || '',
    peso_toneladas: peso_toneladas || '', tipo_carga: tipo_carga || '', descripcion_carga: descripcion_carga || '',
    empresa: empresa || '', urgente: !!urgente, exigencia_calidad: exigencia_calidad || null,
    creada: ahora(), estado: 'buscando', ola: 0, ultimaOlaEn: null,
    proveedores: {}, pendientes: pendientes || [],
    ganador: null, colocadoEn: null,
    seguimiento: { estado: 'pendiente' },
    avisos: {},
  };
  guardar();
  return db.colocaciones[folio];
}

const obtener = folio => db.colocaciones[folio] || null;
// `let` (no `const`) a propósito — ver _INTERNO_reemplazarTodas más abajo:
// todas las funciones de este archivo (abiertas, estadisticas, ranking,
// comparativo...) llaman a `todas()` por esta misma referencia de closure,
// así que reasignarla aquí basta para que TODAS la usen, sin tocar cada una.
let todas = () => Object.values(db.colocaciones);
const abiertas = () => todas().filter(c => c.estado === 'buscando');

// SOLO PARA PRUEBAS (pedido explícito del usuario, Fase 4.5, 01-dic-2026):
// colocaciones.js no tiene función de borrado, así que no hay forma segura
// de escribir historial de prueba en data/sofia-operacion.json y limpiarlo
// después. Este hook permite a un script de prueba sustituir todas() por
// datos ficticios FECHADOS en memoria, correr estadisticas()/ranking()/etc.
// con ellos, y restaurar el original al terminar — nunca toca el archivo
// real. JAMÁS llamar esto fuera de scripts/test-*.js.
// Actualiza TANTO la referencia interna (de la que dependen estadisticas/
// ranking/comparativo/etc.) COMO la propiedad exportada (de la que dependen
// módulos externos como capacityForecasting.js que llaman colocaciones.todas()
// directamente) — las dos deben apuntar a la misma función ficticia mientras
// dure la prueba.
function _INTERNO_reemplazarTodas(fn) { todas = fn; module.exports.todas = fn; }
function _INTERNO_restaurarTodas() { const original = () => Object.values(db.colocaciones); todas = original; module.exports.todas = original; }

function marcarContactado(folio, prov, ola) {
  const c = obtener(folio); if (!c) return;
  const k = tel10(prov.telefono);
  c.proveedores[k] = { tel: prov.telefono, nombre: prov.nombre, id: prov.id || null, ola, contactadoEn: ahora(), estado: 'esperando', respondioEn: null, oferta: null, recordatorioEn: null };
  c.pendientes = c.pendientes.filter(p => tel10(p.telefono) !== k);
  c.ola = Math.max(c.ola, ola); c.ultimaOlaEn = ahora();
  guardar();
}

// Colocaciones abiertas (o recién colocadas) donde este teléfono fue contactado, la más reciente primero
function porTelefono(telefono, soloAbiertas = true) {
  const k = tel10(telefono);
  return todas()
    .filter(c => c.proveedores[k] && (!soloAbiertas || c.estado === 'buscando'))
    .sort((a, b) => new Date(c2(b, k)) - new Date(c2(a, k)));
}
const c2 = (c, k) => c.proveedores[k].contactadoEn;

// Cualquier mensaje entrante del proveedor = respondió (aunque aún no dé oferta)
function registrarRespuesta(telefono) {
  const k = tel10(telefono);
  const c = porTelefono(telefono)[0];
  if (!c) return null;
  const p = c.proveedores[k];
  if (p.estado === 'esperando') { p.estado = 'respondio'; p.respondioEn = ahora(); guardar(); }
  return c.folio;
}

function registrarOferta(telefono, { disponible, precio, unidad, notas }) {
  const k = tel10(telefono);
  const c = porTelefono(telefono)[0];
  if (!c) return null;
  const p = c.proveedores[k];
  p.respondioEn = p.respondioEn || ahora();
  const n = Number(String(precio || '').replace(/[^\d.]/g, ''));
  if (disponible === false) { p.estado = 'rechazo'; p.oferta = null; }
  else { p.estado = 'acepto'; p.oferta = { precio: isNaN(n) || !n ? null : n, unidad: unidad || null, notas: notas || null, en: ahora() }; }
  guardar();
  return { folio: c.folio, colocacion: c };
}

// Resultado de una llamada de Vapi (el proveedor se identifica por su id de contacto)
function registrarOfertaVapi(folio, proveedorId, { disponible, precio }) {
  const c = obtener(folio); if (!c) return null;
  const p = Object.values(c.proveedores).find(x => String(x.id) === String(proveedorId));
  if (!p) return null;
  return registrarOferta(p.tel, { disponible, precio, unidad: null, notas: 'por llamada' });
}

function asignar(folio, { tel, nombre, precio, aprobadoPor }) {
  const c = obtener(folio); if (!c) return null;
  const k = tel10(tel);
  const p = c.proveedores[k];
  c.ganador = { tel: tel || null, nombre: nombre || p?.nombre || 'Proveedor', precio: precio ?? p?.oferta?.precio ?? null, aprobadoPor: aprobadoPor || null, en: ahora() };
  c.estado = 'colocado'; c.colocadoEn = ahora(); c.pendientes = [];
  c.seguimiento = { estado: 'asignado' };
  c.hitos = { asignado: { en: ahora(), detalle: null } }; c.chequeos = {}; c.alertasSeg = {}; c.retrasos = []; c.checklist = {};
  guardar();
  return c;
}

// ── Hitos del servicio ya colocado ──────────────────────────────────────────
const HITOS = ['asignado', 'unidad_confirmada', 'llego_carga', 'cargado', 'en_ruta', 'llego_destino', 'entregado', 'evidencia'];
const idxHito = h => HITOS.indexOf(h);
// ¿ya se alcanzó este hito (o uno posterior)?
function hitoAlcanzado(c, hito) {
  const i = idxHito(hito);
  return Object.keys(c.hitos || {}).some(h => idxHito(h) >= i && h !== 'evidencia') || (hito === 'evidencia' && !!c.hitos?.evidencia);
}
function marcarHito(folio, hito, detalle) {
  const c = obtener(folio); if (!c || idxHito(hito) < 0) return null;
  c.hitos = c.hitos || {};
  if (!c.hitos[hito]) c.hitos[hito] = { en: ahora(), detalle: detalle ? String(detalle).slice(0, 200) : null };
  c.seguimiento = { ...c.seguimiento, estado: hito, actualizadoEn: ahora() };
  guardar(); return c;
}
// ── Checklist de control de calidad para autorizar la carga ─────────────────
const CHECKLIST = [
  { clave: 'unidad',    label: 'Fotos o video de la unidad (interior y exterior)' },
  { clave: 'llantas',   label: 'Video del estado de las llantas' },
  { clave: 'gps',       label: 'Foto del GPS activo (pantalla encendida con señal)' },
  { clave: 'seguridad', label: 'Equipo de seguridad (casco, chaleco, zapatos)' },
  { clave: 'bitacora',  label: 'Bitácora de mantenimiento' },
];
function estadoChecklist(c) {
  const rec = c.checklist || {};
  return CHECKLIST.map(i => ({ ...i, recibido: !!rec[i.clave], en: rec[i.clave]?.en || null, detalle: rec[i.clave]?.detalle || null }));
}
const checklistCompleto = c => estadoChecklist(c).every(i => i.recibido);
function marcarChecklist(folio, clave, detalle) {
  const c = obtener(folio); if (!c || !CHECKLIST.some(i => i.clave === clave)) return null;
  c.checklist = c.checklist || {};
  if (!c.checklist[clave]) c.checklist[clave] = { en: ahora(), detalle: detalle ? String(detalle).slice(0, 160) : null };
  guardar(); return c;
}

function registrarRetraso(folio, detalle) {
  const c = obtener(folio); if (!c) return null;
  (c.retrasos = c.retrasos || []).push({ en: ahora(), detalle: detalle ? String(detalle).slice(0, 200) : null });
  guardar(); return c;
}
// Datos del operador/unidad — SOLO se guardan para el equipo; nunca se repiten por chat
function guardarOperador(folio, { nombre, placas, telefono }) {
  const c = obtener(folio); if (!c) return null;
  c.operador = { ...(c.operador || {}), ...(nombre ? { nombre: String(nombre).slice(0, 80) } : {}), ...(placas ? { placas: String(placas).slice(0, 30) } : {}), ...(telefono ? { telefono: String(telefono).slice(0, 30) } : {}), en: ahora() };
  guardar(); return c;
}
function marcarChequeo(folio, clave) { const c = obtener(folio); if (!c) return; (c.chequeos = c.chequeos || {})[clave] = ahora(); guardar(); }
function marcarAlertaSeg(folio, clave) { const c = obtener(folio); if (!c) return; (c.alertasSeg = c.alertasSeg || {})[clave] = ahora(); guardar(); }

// El equipo consiguió unidad por su cuenta, fuera del sistema — se detiene la
// búsqueda activa: no se contacta a más proveedores ni se manda ninguna
// plantilla más para este folio. Distinto de "sin_unidad" (nadie tenía
// disponibilidad): aquí SÍ se resolvió, solo que no fue por este medio.
function detenerBusqueda(folio, motivo) {
  const c = obtener(folio); if (!c) return null;
  if (c.estado !== 'buscando') return c; // ya no estaba en búsqueda activa — nada que detener
  c.estado = 'detenido_equipo';
  c.pendientes = [];
  c.motivoDetenido = motivo || null;
  c.detenidoEn = ahora();
  guardar();
  return c;
}

// Última lectura del motor de monitoreo de NOA para este viaje — riesgo,
// severidad, anomalías detectadas y el resumen de la última decisión. Campo
// propio y separado de todo lo demás que ya guarda la colocación (lo que
// coloca/negocia SOFIA no se toca) — ver backend/services/noaMonitoreo.js.
function actualizarMonitoreoNOA(folio, datos) {
  const c = obtener(folio); if (!c) return null;
  c.monitoreoNOA = { ...(c.monitoreoNOA || {}), ...datos, actualizadoEn: ahora() };
  guardar();
  return c.monitoreoNOA;
}

function cambiarEstado(folio, estado) { const c = obtener(folio); if (!c) return null; c.estado = estado; guardar(); return c; }
function marcarAviso(folio, clave) { const c = obtener(folio); if (!c) return; c.avisos[clave] = ahora(); guardar(); }
// El cliente confirmó que lo necesita con urgencia — salta la ventana de
// horario normal para las siguientes olas de contacto a proveedores.
function marcarUrgente(folio) { const c = obtener(folio); if (!c) return null; c.urgente = true; guardar(); return c; }
function actualizarSeguimiento(folio, parche) {
  const c = obtener(folio); if (!c) return null;
  c.seguimiento = { ...c.seguimiento, ...parche, actualizadoEn: ahora() }; guardar(); return c;
}
function guardarCambios() { guardar(); }

// ── Desempeño de proveedores (base del ranking y de la escalera) ────────────
// `{ desde, hasta }` (opcional, ISO) — FASE 4 (01-dic-2026): ventana de
// tiempo para comparar la evolución de un proveedor (ver
// supplierPerformanceEvolution.js), reutilizando ESTA MISMA fórmula en vez
// de duplicarla. Sin ventana, se comporta exactamente igual que antes
// (compatible con los ~15 llamadores existentes).
function estadisticas(telefono, { desde, hasta } = {}) {
  const k = tel10(telefono);
  const dDesde = desde ? new Date(desde).getTime() : -Infinity;
  const dHasta = hasta ? new Date(hasta).getTime() : Infinity;
  const enVentana = iso => { if (!iso) return false; const t = new Date(iso).getTime(); return t >= dDesde && t <= dHasta; };
  let contactado = 0, respondio = 0, acepto = 0, colocado = 0, cumplido = 0, retraso = 0;
  const tiempos = [];
  for (const c of todas()) {
    const p = c.proveedores[k]; if (!p) continue;
    if (!enVentana(p.contactadoEn)) continue;
    contactado++;
    if (p.respondioEn) { respondio++; tiempos.push((new Date(p.respondioEn) - new Date(p.contactadoEn)) / 60000); }
    if (p.estado === 'acepto') acepto++;
    if (c.ganador && tel10(c.ganador.tel) === k) {
      colocado++;
      if (hitoAlcanzado(c, 'cargado')) cumplido++;
      if ((c.retrasos || []).length) retraso++;
    }
  }
  tiempos.sort((a, b) => a - b);
  const mediana = tiempos.length ? tiempos[Math.floor(tiempos.length / 2)] : null;
  // Suavizado (+1/+2): un proveedor nuevo arranca en 0.5, no en 0 ni en 1
  const tasaResp = (respondio + 1) / (contactado + 2);
  const rapidez = mediana == null ? 0.5 : Math.max(0, Math.min(1, 1 - (mediana - 15) / 105)); // ≤15 min = 1, ≥120 min = 0
  const tasaAcepta = (acepto + 1) / (respondio + 2);
  const cumpl = (cumplido + 1) / (colocado + 2);
  const puntaje = +(0.4 * tasaResp + 0.2 * rapidez + 0.2 * tasaAcepta + 0.2 * cumpl).toFixed(3);
  // CORRECCIÓN CRÍTICA (01-dic-2026, auditoría de integración Fase 4.5):
  // tasaResp/rapidez/tasaAcepta/cumpl se calculaban pero NUNCA se
  // regresaban — solo `puntaje` (el combinado). supplierScore.js (Fase 2)
  // lee exactamente estos 4 campos de este objeto para armar su propio
  // score explicable; sin ellos, recibía `undefined` en cada componente y
  // TODO el score de Fase 2 daba NaN en producción real (nunca se detectó
  // antes porque las pruebas de Fase 2 siempre interceptaban esta función
  // con un objeto sintético que sí traía estos campos). Se agregan sin
  // quitar nada — compatible con los ~15 llamadores existentes que solo
  // usaban `puntaje` y los conteos crudos.
  return { contactado, respondio, acepto, colocado, cumplido, retraso, medianaMin: mediana == null ? null : Math.round(mediana), puntaje, tasaResp, rapidez, tasaAcepta, cumpl };
}

const puntaje = telefono => estadisticas(telefono).puntaje;

// ── Comparativo de ofertas y recomendación ──────────────────────────────────
// costo ajustado = precio × (1.10 − 0.10 × puntaje): a precio igual gana el más
// confiable; un proveedor mucho más barato sigue ganando. Es sugerencia — la
// aprobación siempre es de una persona.
function comparativo(c) {
  const filas = Object.values(c.proveedores)
    .filter(p => p.estado === 'acepto')
    .map(p => {
      const st = estadisticas(p.tel);
      const precio = p.oferta?.precio ?? null;
      return { tel: p.tel, nombre: p.nombre, precio, unidad: p.oferta?.unidad || null, notas: p.oferta?.notas || null, puntaje: st.puntaje, medianaMin: st.medianaMin, colocado: st.colocado, retraso: st.retraso,
        ajustado: precio ? precio * (1.10 - 0.10 * st.puntaje) : Infinity };
    })
    .sort((a, b) => a.ajustado - b.ajustado);
  if (filas[0] && filas[0].ajustado !== Infinity) filas[0].recomendado = true;
  return filas;
}

function ranking() {
  const tels = new Map();
  for (const c of todas()) for (const p of Object.values(c.proveedores)) tels.set(tel10(p.tel), p);
  return [...tels.values()].map(p => ({ tel: p.tel, nombre: p.nombre, ...estadisticas(p.tel) })).sort((a, b) => b.puntaje - a.puntaje);
}

// ── Sugerencias que hace un proveedor (rutas / unidades) — las aprueba una persona ─
function agregarSugerencia({ telefono, nombre, tipo, valor }) {
  if (!telefono || !valor || !['ruta_agregar', 'ruta_quitar', 'unidad_agregar'].includes(tipo)) return null;
  const dup = db.sugerencias.find(s => s.estado === 'pendiente' && tel10(s.telefono) === tel10(telefono) && s.tipo === tipo && s.valor.toLowerCase() === String(valor).toLowerCase());
  if (dup) return dup;
  const s = { id: 'SG-' + Date.now().toString(36).toUpperCase(), telefono, nombre: nombre || '', tipo, valor: String(valor).slice(0, 120), estado: 'pendiente', creada: ahora() };
  db.sugerencias.push(s); db.sugerencias = db.sugerencias.slice(-300); guardar();
  return s;
}
const sugerencias = (estado = 'pendiente') => db.sugerencias.filter(s => !estado || s.estado === estado);
function resolverSugerencia(id, estado) { const s = db.sugerencias.find(x => x.id === id); if (!s) return null; s.estado = estado; s.resueltaEn = ahora(); guardar(); return s; }

// ── Disponibilidad futura prometida por un proveedor ("el miércoles tengo unidad") ──
// SOFIA la guarda y, la mañana de ese día, le manda una plantilla aprobada de
// seguimiento (fuera de la ventana de 24 h de WhatsApp solo se pueden plantillas).
// No hace falta tener los 4 datos: con teléfono + al menos uno de fecha/ruta/
// unidad/detalle ya se guarda — lo que falte lo completa el reporte con
// "Por definir" (ver notifier.js). Sin fecha, nunca vence sola ni dispara el
// recordatorio automático del día (tickDisponibilidades la deja en pie).
function agregarDisponibilidad({ telefono, nombre, fecha, ruta, unidad, detalle }) {
  if (!telefono) return null;
  const fechaValida = /^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) ? fecha : null;
  if (fechaValida && fechaValida < fechaMTY()) return null; // ya pasó — no es una promesa a futuro
  if (!fechaValida && !ruta && !unidad && !detalle) return null; // nada útil que guardar

  // Mismo proveedor, misma fecha (o ambos sin fecha) ya en pie → se completa
  // en vez de crear una fila duplicada.
  const activa = db.disponibilidades.find(d => ['pendiente', 'recordada'].includes(d.estado) && tel10(d.telefono) === tel10(telefono) && (d.fecha || null) === (fechaValida || null));
  if (activa) {
    if (ruta && !activa.ruta) activa.ruta = String(ruta).slice(0, 120);
    if (unidad && !activa.unidad) activa.unidad = String(unidad).slice(0, 80);
    if (detalle) activa.detalle = String(detalle).slice(0, 200);
    if (nombre && !activa.nombre) activa.nombre = nombre;
    guardar();
    return activa;
  }

  const d = { id: 'DP-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase(), telefono, nombre: nombre || '', fecha: fechaValida || '', ruta: ruta ? String(ruta).slice(0, 120) : '', unidad: unidad ? String(unidad).slice(0, 80) : '', detalle: detalle ? String(detalle).slice(0, 200) : '', creada: ahora(), estado: 'pendiente', recordatorioEn: null };
  db.disponibilidades.push(d); db.disponibilidades = db.disponibilidades.slice(-500); guardar();
  return d;
}
const disponibilidades = () => db.disponibilidades.slice();
function actualizarDisponibilidad(id, parche) { const d = db.disponibilidades.find(x => x.id === id); if (!d) return null; Object.assign(d, parche); guardar(); return d; }

// ── Flota propia que un proveedor negocia directo con nosotros ──────────────
// Pedido explícito del usuario (27-nov-2026): cuando un proveedor que dijo
// "no tengo unidades" para una carga puntual resulta que SÍ tiene flota
// propia, SOFIA negocia que libere una o varias unidades y en qué días de la
// semana — esto se guarda aparte de "disponibilidades" (que es una promesa
// puntual para una fecha concreta): aquí es un patrón semanal recurrente por
// proveedor, no una fecha única.
function normalizarDia(d) {
  return String(d || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}
function registrarFlota({ telefono, nombre, total_unidades, dias, notas }) {
  if (!telefono) return null;
  const diasNorm = Array.isArray(dias) ? [...new Set(dias.map(normalizarDia).filter(Boolean))] : [];
  const existente = db.flotaNegociada.find(f => tel10(f.telefono) === tel10(telefono));
  if (existente) {
    if (total_unidades != null) existente.total_unidades = total_unidades;
    if (diasNorm.length) existente.dias = diasNorm;
    if (notas) existente.notas = String(notas).slice(0, 200);
    if (nombre && !existente.nombre) existente.nombre = nombre;
    existente.actualizada = ahora();
    guardar();
    return existente;
  }
  const f = {
    id: 'FL-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase(),
    telefono, nombre: nombre || '', total_unidades: total_unidades ?? null, dias: diasNorm,
    notas: notas ? String(notas).slice(0, 200) : '', creada: ahora(), actualizada: ahora(),
    avisoInmediatoEn: null, ultimoAvisoDia: {},
  };
  db.flotaNegociada.push(f); db.flotaNegociada = db.flotaNegociada.slice(-300); guardar();
  return f;
}
const flotaNegociada = () => db.flotaNegociada.slice();
function marcarAvisoFlotaInmediato(id) { const f = db.flotaNegociada.find(x => x.id === id); if (!f) return null; f.avisoInmediatoEn = ahora(); guardar(); return f; }
function marcarAvisoFlotaDia(id, dia) { const f = db.flotaNegociada.find(x => x.id === id); if (!f) return null; f.ultimoAvisoDia = f.ultimoAvisoDia || {}; f.ultimoAvisoDia[dia] = fechaMTY(); guardar(); return f; }

// Dashboard de disponibilidad por ruta — pedido explícito del usuario
// (27-oct-2026): "filtro por ruta y automáticamente me dice qué proveedores
// tienen disponibilidad", en vez de tener que preguntar 1:1 a cada uno.
// Reusa el mismo motor de zonas metropolitanas de rutasProveedor.js (el que
// ya corrige Monterrey↔CDMX) para que un proveedor que dijo "tengo
// disponibilidad para Tultitlán" aparezca si buscas "Ciudad de México".
// Solo cuenta lo vigente: pendiente/recordada y, si tiene fecha, que no
// haya pasado ya (mismo criterio que reporteDisponibilidad.js).
function buscarDisponibilidadPorRuta(origen, destino) {
  const hoy = fechaMTY();
  return db.disponibilidades.filter(d => {
    if (!['pendiente', 'recordada'].includes(d.estado)) return false;
    if (d.fecha && d.fecha < hoy) return false;
    if (!d.ruta) return false;
    return rutasProveedor.cubreRuta(d.ruta, origen, destino).ok;
  });
}

// ── Base de los KPIs ────────────────────────────────────────────────────────
function kpiBase(fecha = fechaMTY()) {
  const mes = fecha.slice(0, 7);
  const cs = todas();
  const colocadasHoy = cs.filter(c => c.colocadoEn && fechaMTY(c.colocadoEn) === fecha);
  const delDia = new Set([...cs.filter(c => fechaMTY(c.creada) === fecha).map(c => c.folio), ...colocadasHoy.map(c => c.folio)]);
  const colocadasMes = cs.filter(c => c.colocadoEn && fechaMTY(c.colocadoEn).slice(0, 7) === mes);
  return { serviciosDelDia: delDia.size, colocadosHoy: colocadasHoy.length, colocadosMes: colocadasMes.length };
}

const kpiMeta = () => db.kpi;
function kpiGuardar(parche) { db.kpi = { ...db.kpi, ...parche }; guardar(); }

module.exports = {
  fechaMTY, tel10, crear, obtener, todas, abiertas, marcarContactado, porTelefono, registrarRespuesta, registrarOferta, registrarOfertaVapi,
  CHECKLIST, estadoChecklist, checklistCompleto, marcarChecklist,
  HITOS, hitoAlcanzado, marcarHito, registrarRetraso, guardarOperador, marcarChequeo, marcarAlertaSeg,
  detenerBusqueda, asignar, cambiarEstado, marcarAviso, marcarUrgente, actualizarSeguimiento, actualizarMonitoreoNOA, guardarCambios, estadisticas, puntaje, comparativo, ranking,
  agregarDisponibilidad, disponibilidades, actualizarDisponibilidad, buscarDisponibilidadPorRuta,
  agregarSugerencia, sugerencias, resolverSugerencia, kpiBase, kpiMeta, kpiGuardar,
  normalizarDia, registrarFlota, flotaNegociada, marcarAvisoFlotaInmediato, marcarAvisoFlotaDia,
  _INTERNO_reemplazarTodas, _INTERNO_restaurarTodas,
};
