// ── FASE 3 — Capacity Commitment Manager ─────────────────────────────────────
// Pedido explícito del usuario (01-dic-2026): evitar que la capacidad de un
// proveedor se comprometa dos veces desde folios distintos al mismo tiempo.
//
// `capacidad_ofrecida`/`capacidad_semanal_potencial` siguen viviendo SOLO en
// contactos.js (memoria operativa de Fase 1) — este módulo nunca los duplica,
// solo CUENTA consumo contra ese número vía la tabla compromisos_capacidad
// (ver backend/db/db.js, lock transaccional con pg_advisory_xact_lock).
//
// Dos estados de compromiso, tal como los pidió el usuario (distinguir
// "reservada" de "confirmada"):
//   - reservado: provisional, con vencimiento (TTL) — se crea cuando un
//     proveedor OFRECE unidad en chat para un folio, mientras se espera
//     aprobación humana. Si nadie aprueba a tiempo, se vence solo.
//   - confirmado: permanente (hasta que se libere a mano) — se crea/promueve
//     cuando sofiaOperacion.aprobar() cierra de verdad el folio con ese
//     proveedor.
//
// SIN Postgres (USA_DB=false): cae a un modo DEGRADADO en memoria — mismas
// funciones, mismo candado por proveedor+semana (promesa encadenada, igual
// criterio que contactos.js Fase 1), pero SIN garantía transaccional real ni
// persistencia entre reinicios. Se avisa una sola vez al arrancar.
const db = require('../db/db');
const contactos = require('./contactos');

const USA_DB = !!process.env.DATABASE_URL;
const TTL_RESERVA_MIN = Number(process.env.CAPACIDAD_TTL_RESERVA_MIN || 60);

if (!USA_DB) {
  console.warn('[capacityCommitmentManager] Sin DATABASE_URL — modo DEGRADADO en memoria: sin garantía transaccional real ni persistencia entre reinicios. No usar así en producción con más de un proceso.');
}

// Mismo parser que fechaCargaDate() en sofiaOperacion.js (duplicado a
// propósito, no importado — evita una dependencia circular, ya que
// sofiaOperacion.js requiere este archivo). "fecha_carga" casi nunca llega
// como YYYY-MM-DD puro: es texto libre del folio ("29/09/2026 20:00",
// "mañana", etc.) — si no se reconoce aquí tampoco, hay que mantenerlo en
// sync con ese otro parser.
function fechaLibreADate(txt) {
  const m = String(txt || '').match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (!m) return null;
  const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1]), 12));
  return isNaN(d) ? null : d;
}

// Semana ISO (YYYY-Www) en hora de Monterrey — "capacidad semanal" es
// semanal, no por fecha exacta, así que los compromisos se agrupan por
// semana, no por día.
//
// CORRECCIÓN (01-dic-2026, auditoría de cierre de Fase 3): antes, una fecha
// que no matcheaba el formato YYYY-MM-DD estricto (el caso MÁS común en la
// práctica — fecha_carga es texto libre) caía a `new Date()` = "ahora
// mismo". Eso significa que dos folios con el MISMO proveedor y la MISMA
// semana de viaje real, pero aprobados en semanas de CALENDARIO distintas,
// nunca competían por la misma capacidad — un riesgo real de
// sobreasignación, justo lo contrario de lo que pide este módulo. Ahora se
// intenta reconocer fechas en formato libre (dd/mm/aaaa) y, si de plano no
// se puede interpretar nada, se usa un bucket FIJO (no depende de cuándo se
// llama) — más conservador: prefiere hacer competir capacidad que no
// debería, antes que dejar pasar una colisión real.
// CORRECCIÓN (01-dic-2026, auditoría final de seguridad operativa): la
// columna `semana` en Postgres es VARCHAR(10) — el sentinela anterior
// ('sin-fecha-confirmada', 21 caracteres) truena con un error real de
// Postgres ("value too long") en cuanto se llama reservarCapacidad() sin
// fecha, que es justo lo que hacía el endpoint de confirmación admin antes
// de la corrección de abajo (confirmarPropuestaGuardada sin opts). Debe
// caber en 10 caracteres.
const SEMANA_SIN_FECHA = 'sin-fecha'; // 9 caracteres
function semanaISO(fechaStr) {
  let base;
  if (/^\d{4}-\d{2}-\d{2}$/.test(fechaStr || '')) base = new Date(fechaStr + 'T12:00:00Z');
  else {
    const libre = fechaLibreADate(fechaStr);
    if (!libre) return SEMANA_SIN_FECHA;
    base = libre;
  }
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  const dayNum = (d.getUTCDay() + 6) % 7; // lunes=0
  d.setUTCDate(d.getUTCDate() - dayNum + 3); // jueves de esa semana ISO
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

// ── Modo degradado (sin Postgres) ───────────────────────────────────────────
const _memCompromisos = []; // { id, folio, proveedorTelefono, semana, estado, unidades, expiraEn, ... }
const _memColas = new Map(); // "tel|semana" → promesa encadenada
let _memSeq = 0;
function _memEncolar(key, fn) {
  const anterior = _memColas.get(key) || Promise.resolve();
  const turno = anterior.catch(() => {}).then(fn);
  _memColas.set(key, turno);
  return turno.finally(() => { if (_memColas.get(key) === turno) _memColas.delete(key); });
}
function _memReservar({ folio, proveedorTelefono, semana, fecha, origen, destino, tipoUnidad, unidades, capacidadMaxima, estadoInicial }) {
  return _memEncolar(`${proveedorTelefono}|${semana}`, () => {
    // Mismo dedup por (folio, proveedor) que la versión Postgres — ver
    // comentario en db.reservarCompromisoCapacidad.
    const existente = _memCompromisos.find(c => c.folio === folio && c.proveedor_telefono === proveedorTelefono && ['reservado', 'confirmado'].includes(c.estado));
    if (existente) return { ok: true, compromiso: existente, restante: null, yaExistia: true };

    let restante = null;
    if (capacidadMaxima != null) {
      const comprometidas = _memCompromisos.filter(c => c.proveedorTelefono === proveedorTelefono && c.semana === semana && ['reservado', 'confirmado'].includes(c.estado)).reduce((s, c) => s + c.unidades, 0);
      restante = capacidadMaxima - comprometidas;
      if (unidades > restante) return { ok: false, motivo: 'capacidad_agotada', comprometidas, capacidadMaxima, restante };
    }
    const compromiso = { id: 'CC-MEM-' + (++_memSeq), folio, proveedor_telefono: proveedorTelefono, semana, fecha, origen, destino, tipo_unidad: tipoUnidad, unidades, estado: estadoInicial, creado_en: new Date().toISOString(), expira_en: estadoInicial === 'reservado' ? new Date(Date.now() + TTL_RESERVA_MIN * 60000).toISOString() : null };
    _memCompromisos.push(compromiso);
    return { ok: true, compromiso, restante: restante == null ? null : restante - unidades };
  });
}

// ── API pública (misma forma en modo Postgres y en modo degradado) ─────────

// Intenta reservar/confirmar capacidad. `capacidadMaxima` es OPCIONAL: si no
// se pasa (o es null), no hay techo que checar — se registra el compromiso
// sin bloquear a nadie (nunca se inventa un límite que el proveedor no dio).
async function reservarCapacidad({ folio, proveedorTelefono, fecha, origen, destino, tipoUnidad, unidades = 1, estadoInicial = 'reservado' }) {
  if (!folio || !proveedorTelefono) return { ok: false, motivo: 'faltan_datos' };
  const semana = semanaISO(fecha);

  // Capacidad declarada del proveedor (Fase 1) — fuente de verdad única,
  // nunca se copia aquí, solo se LEE para decidir si hay techo o no.
  let capacidadMaxima = null;
  try {
    const perfil = await contactos.obtenerPerfilOperativo(proveedorTelefono, 'sofia');
    const campo = perfil && (perfil.capacidad_ofrecida || perfil.capacidad_semanal_potencial);
    if (campo && campo.valor > 0 && contactos.confianzaEfectiva(campo) !== 'vencido') capacidadMaxima = campo.valor;
  } catch (e) { console.error('[capacityCommitmentManager] Error leyendo capacidad declarada:', e.message); }

  const args = { folio, proveedorTelefono, semana, fecha, origen, destino, tipoUnidad, unidades, capacidadMaxima, estadoInicial, ttlMinutos: TTL_RESERVA_MIN };
  if (USA_DB) {
    try { return await db.reservarCompromisoCapacidad(args); }
    catch (e) { console.error('[capacityCommitmentManager] Postgres falló reservando capacidad, cae a memoria (degradado):', e.message); }
  }
  return _memReservar(args);
}

async function confirmarCapacidad(folio, proveedorTelefono) {
  if (USA_DB) {
    try { return await db.confirmarCompromisoCapacidad(folio, proveedorTelefono); }
    catch (e) { console.error('[capacityCommitmentManager] Postgres falló confirmando, cae a memoria:', e.message); }
  }
  const afectados = _memCompromisos.filter(c => c.folio === folio && c.proveedor_telefono === proveedorTelefono && c.estado === 'reservado');
  afectados.forEach(c => { c.estado = 'confirmado'; c.expira_en = null; });
  return afectados;
}

async function liberarCapacidad({ id, folio, proveedorTelefono, proveedorExcluir, motivo, estadoNuevo = 'liberado', soloEstados = ['reservado', 'confirmado'] } = {}) {
  if (USA_DB) {
    try { return await db.liberarCompromisoCapacidad({ id, folio, proveedorTelefono, proveedorExcluir, motivo, estadoNuevo, soloEstados }); }
    catch (e) { console.error('[capacityCommitmentManager] Postgres falló liberando, cae a memoria:', e.message); }
  }
  const afectados = _memCompromisos.filter(c =>
    (!id || c.id === id) && (!folio || c.folio === folio) &&
    (!proveedorTelefono || c.proveedor_telefono === proveedorTelefono) &&
    (!proveedorExcluir || c.proveedor_telefono !== proveedorExcluir) &&
    soloEstados.includes(c.estado)
  );
  afectados.forEach(c => { c.estado = estadoNuevo; c.motivo = motivo || null; c.expira_en = null; });
  return afectados;
}

async function tickExpiracion() {
  if (USA_DB) {
    try { return await db.expirarCompromisosVencidos(); }
    catch (e) { console.error('[capacityCommitmentManager] Error expirando compromisos:', e.message); return []; }
  }
  const ahora = Date.now();
  const vencidos = _memCompromisos.filter(c => c.estado === 'reservado' && c.expira_en && new Date(c.expira_en).getTime() < ahora);
  vencidos.forEach(c => { c.estado = 'vencido'; });
  return vencidos;
}

async function compromisosActivos(proveedorTelefono, fecha) {
  const semana = semanaISO(fecha);
  if (USA_DB) {
    try { return await db.compromisosActivos(proveedorTelefono, semana); }
    catch (e) { console.error('[capacityCommitmentManager] Error leyendo compromisos activos:', e.message); return []; }
  }
  return _memCompromisos.filter(c => c.proveedor_telefono === proveedorTelefono && c.semana === semana && ['reservado', 'confirmado'].includes(c.estado));
}

// Capacidad restante real (declarada − comprometido) — lo que supplierScore.js
// (Fase 2) debe usar en vez de la capacidad declarada cruda, para que el
// ranking refleje lo que de verdad queda libre, no solo lo que el proveedor
// dijo en general.
async function capacidadRestante(proveedorTelefono, fecha) {
  let perfil = null;
  try { perfil = await contactos.obtenerPerfilOperativo(proveedorTelefono, 'sofia'); } catch { perfil = null; }
  const campo = perfil && (perfil.capacidad_ofrecida || perfil.capacidad_semanal_potencial);
  if (!campo || campo.valor == null || contactos.confianzaEfectiva(campo) === 'vencido') return null; // sin techo declarado/vigente
  const activos = await compromisosActivos(proveedorTelefono, fecha);
  const comprometidas = activos.reduce((s, c) => s + (c.unidades || 0), 0);
  return Math.max(0, campo.valor - comprometidas);
}

function iniciar() {
  setInterval(() => tickExpiracion().catch(e => console.error('[capacityCommitmentManager]', e.message)), 5 * 60 * 1000);
  console.log(`[capacityCommitmentManager] Activo (${USA_DB ? 'Postgres, lock transaccional' : 'DEGRADADO en memoria'}) — TTL de reserva: ${TTL_RESERVA_MIN} min`);
}

module.exports = { reservarCapacidad, confirmarCapacidad, liberarCapacidad, tickExpiracion, compromisosActivos, capacidadRestante, semanaISO, iniciar };
