// ── Memoria compartida cross-agente (MARÍA/SOFIA/NOA) — contactos + interacciones ─
// Solo se guarda un contacto cuando hay un cierre real (venta/acuerdo confirmado),
// nunca por un prospecto que no llegó a nada — ver los call sites en server-lite.js.
//
// Con DATABASE_URL configurada, persiste en Postgres. Sin ella (modo server-lite,
// como corre hoy en producción), cae a un archivo JSON en disco — antes esto se
// omitía en silencio sin DATABASE_URL, así que en la práctica nunca se guardaba
// nada. Mismo patrón que ordersStore.js/leads.js: cada función atrapa sus propios
// errores y degrada en vez de propagar la excepción.
const fs   = require('fs');
const path = require('path');
const db = require('../db/db');
const claude = require('./claude');

const USA_DB = !!process.env.DATABASE_URL;
const FILE = path.join(__dirname, '../../data/contactos.json');
const MAX_REGISTROS = 3000;

function cargar() {
  try {
    if (fs.existsSync(FILE)) return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {}
  return [];
}

let cache = cargar();

// Síncrona e inmediata (sin debounce) — mismo criterio que outboundRateLimit.js
// e incidentesNOA.js (corregidos tras el incidente del 30-oct-2026): un
// debounce aquí pierde el guardado si el proceso termina/truena antes de que
// el timer dispare (incluido un script corto que haga varios upserts seguidos
// y termine en menos de 500ms).
function guardarDisco() {
  try { fs.writeFileSync(FILE, JSON.stringify(cache, null, 2)); }
  catch (e) { console.error('[Contactos] Error guardando en disco:', e.message); }
}

function normalizarTelefono(t) {
  return (t || '').replace(/\D/g, '').slice(-10);
}

function upsertEnMemoria({ agente, tipo, nombre_completo, puesto, telefono, email, empresa, tipo_carga, resumen_interaccion, canal, notas, rutas, unidades, rfc, estatus, prioridad, exigencia_calidad, sla_urgencia, planner_asignado }) {
  const AGENTE = (agente || '').toUpperCase();
  const tel = normalizarTelefono(telefono);
  let existente = null;
  if (tel) existente = cache.find(c => normalizarTelefono(c.telefono) === tel);
  if (!existente && email) existente = cache.find(c => c.email && c.email.toLowerCase() === email.toLowerCase());

  const ahora = new Date().toISOString();
  let contacto;
  if (existente) {
    existente.nombre_completo = nombre_completo || existente.nombre_completo;
    existente.puesto          = puesto || existente.puesto;
    existente.telefono        = telefono || existente.telefono;
    existente.email           = email || existente.email;
    existente.empresa         = empresa || existente.empresa;
    existente.tipo_carga      = tipo_carga || existente.tipo_carga;
    existente.tipo            = tipo || existente.tipo;
    existente.notas           = notas || existente.notas;
    existente.rutas           = rutas || existente.rutas;
    existente.unidades        = unidades || existente.unidades;
    existente.rfc             = rfc || existente.rfc;
    existente.estatus         = estatus || existente.estatus || (tipo === 'cliente' || existente.tipo === 'cliente' ? 'Activo' : existente.estatus);
    existente.prioridad       = prioridad || existente.prioridad;
    existente.exigencia_calidad = exigencia_calidad || existente.exigencia_calidad;
    existente.sla_urgencia    = sla_urgencia || existente.sla_urgencia;
    existente.planner_asignado = planner_asignado || existente.planner_asignado;
    // perfil_relacion/perfil_actualizado NO se tocan aquí — los escribe
    // únicamente actualizarPerfilSiCorresponde() (ver abajo), nunca un upsert normal.
    existente.fecha_ultimo_contacto = ahora;
    contacto = existente;
  } else {
    contacto = {
      id: `CT-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`, // el sufijo evita choques cuando se crean varios en el mismo milisegundo
      agente_asignado: AGENTE, tipo: tipo || null,
      nombre_completo: nombre_completo || 'Sin nombre', puesto: puesto || null, telefono: telefono || null,
      email: email || null, empresa: empresa || null, tipo_carga: tipo_carga || null, notas: notas || null, rutas: rutas || null, unidades: unidades || null,
      rfc: rfc || null, estatus: estatus || (tipo === 'cliente' ? 'Activo' : null),
      // Perfil de cliente — pedido explícito del usuario (26-oct-2026): "top5"
      // dispara búsqueda de proveedores con urgencia (ver sofiaOperacion.js);
      // exigencia_calidad es el manual de calidad en texto libre (ej. Smurfit);
      // sla_urgencia es una nota libre de cómo manejarlo (ej. "nunca dejarlo esperando").
      prioridad: prioridad || null, exigencia_calidad: exigencia_calidad || null, sla_urgencia: sla_urgencia || null,
      // Planner humano de ABSTORAGES (Claudia/Gabriel/Yamilet/Abigail) dueño de
      // este proveedor — pedido explícito del usuario (03-nov-2026): SOFIA se
      // presenta como "asistente de [planner]" con los proveedores de cada uno.
      planner_asignado: planner_asignado || null,
      fecha_primer_contacto: ahora, fecha_ultimo_contacto: ahora, created_at: ahora,
    };
    cache.push(contacto);
    if (cache.length > MAX_REGISTROS) cache = cache.slice(-MAX_REGISTROS);
  }

  contacto.interacciones = contacto.interacciones || [];
  contacto.interacciones.unshift({ agente: AGENTE, canal: canal || 'otro', resumen: resumen_interaccion || null, fecha: ahora });
  contacto.interacciones = contacto.interacciones.slice(0, 50);

  guardarDisco();
  return contacto;
}

async function upsertContacto(datos) {
  if (USA_DB) {
    try {
      const contacto = await db.upsertContacto(datos);
      console.log(`[Contactos] Upsert (Postgres) ${datos.agente} → ${contacto.nombre_completo} (${contacto.id})`);
      // db.upsertContacto() no regresa las interacciones (están en otra tabla) —
      // se piden aparte solo para decidir si toca regenerar el perfil.
      db.obtenerContactoDetalle(contacto.id)
        .then(detalle => actualizarPerfilSiCorresponde(detalle || contacto))
        .catch(e => console.error('[Contactos] Error actualizando perfil de relación:', e.message));
      return contacto;
    } catch (e) {
      console.error('[Contactos] Postgres falló en upsert, cae a archivo:', e.message);
    }
  }
  const contacto = upsertEnMemoria(datos);
  console.log(`[Contactos] Upsert (archivo) ${datos.agente} → ${contacto.nombre_completo} (${contacto.id})`);
  actualizarPerfilSiCorresponde(contacto).catch(e => console.error('[Contactos] Error actualizando perfil de relación:', e.message));
  return contacto;
}

// ── Perfil de relación — se auto-genera solo, nadie lo escribe a mano ───────
// Pedido explícito del usuario (26-oct-2026): "que tengan en memoria TOOODO
// sobre clientes y proveedores" y se les dé un trato MUY personalizado. Cada
// vez que se registra una interacción nueva con un contacto, en segundo plano
// (nunca bloquea la respuesta al usuario) se manda el historial reciente a
// Claude (modelo barato, el mismo que ya usa negociacion-wa.js) y se le pide
// un resumen corto de PATRONES DE COMPORTAMIENTO — no datos que ya están en
// otros campos (eso sería redundante), sino cómo es tratar con esta persona:
// estilo de comunicación, confiabilidad, forma de negociar, preferencias,
// focos rojos. Se guarda reemplazando el anterior (no se acumula sin límite)
// y se inyecta en bloqueContactoConocido() cada vez que la IA habla con ella.
//
// Throttle: no se regenera en cada upsert (serían demasiadas llamadas si hay
// varias interacciones seguidas en minutos) — solo si pasaron al menos
// PERFIL_MIN_MINUTOS desde la última vez, y solo si ya hay al menos 2
// interacciones registradas (con 1 sola no hay patrón que resumir).
const PERFIL_MIN_MINUTOS = Number(process.env.PERFIL_RELACION_MIN_MINUTOS || 15);

async function actualizarPerfilSiCorresponde(contacto) {
  if (!contacto || !contacto.id) return;
  const interacciones = contacto.interacciones || [];
  if (interacciones.length < 2) return; // nada que resumir todavía
  if (contacto.perfil_actualizado) {
    const minDesde = (Date.now() - new Date(contacto.perfil_actualizado).getTime()) / 60000;
    if (minDesde < PERFIL_MIN_MINUTOS) return;
  }
  const texto = await generarPerfilRelacion(contacto);
  if (texto === null) return; // la IA no encontró patrón suficiente — no se sobreescribe con vacío
  await guardarPerfilRelacion(contacto.id, texto);
}

async function generarPerfilRelacion(contacto) {
  const interacciones = (contacto.interacciones || []).slice(0, 15)
    .map(i => `- ${new Date(i.fecha).toLocaleDateString('es-MX')} (${i.canal || 'otro'}, ${i.agente}): ${i.resumen || 'sin detalle'}`)
    .join('\n');
  const systemPrompt = `Analizas el historial de interacciones de un ${contacto.tipo || 'contacto'} de una empresa de logística (ABSTORAGES) para generar un perfil de relación que otra IA va a leer antes de hablar con esta persona, para darle un trato personalizado.

Responde SOLO con 3 a 6 viñetas cortas (una línea cada una, empezando con "- "), en español, sobre PATRONES DE COMPORTAMIENTO observables en el historial — nunca inventes nada que no esté respaldado por las interacciones:
- Estilo de comunicación (formal/relajado, rápido/lento para responder, por texto o llamada)
- Confiabilidad (cumple lo que promete, es puntual, cancela seguido)
- Forma de negociar o de pedir las cosas (flexible, exigente, regatea, va directo al grano)
- Preferencias detectadas (horarios, forma de contacto, tipo de unidad, rutas que prefiere)
- Focos rojos si los hay (quejas recurrentes, pagos tardíos, cancelaciones) — en tono profesional, nunca ofensivo

Si el historial no tiene suficiente información para ninguno de estos puntos, responde exactamente: SIN_PATRON
Nunca repitas datos que ya estarían en otros campos (nombre, empresa, rutas, teléfono) — solo comportamiento.`;

  try {
    const raw = await claude.chat(systemPrompt, [{ role: 'user', content: `Historial de interacciones:\n${interacciones}` }], { maxTokens: 400 });
    const limpio = raw.trim();
    if (!limpio || limpio.includes('SIN_PATRON')) return null;
    return limpio.slice(0, 1500);
  } catch (e) {
    console.error('[Contactos] Error generando perfil de relación:', e.message);
    return null;
  }
}

async function guardarPerfilRelacion(id, texto) {
  if (USA_DB) {
    try { await db.actualizarPerfilRelacion(id, texto); return; }
    catch (e) { console.error('[Contactos] Postgres falló guardando perfil de relación, cae a archivo:', e.message); }
  }
  const c = cache.find(x => x.id === id);
  if (!c) return;
  c.perfil_relacion = texto;
  c.perfil_actualizado = new Date().toISOString();
  guardarDisco();
}

// ── FASE 1 (SOFIA AI Phase 1, pedido explícito del usuario, 01-dic-2026) ────
// Memoria operativa ESTRUCTURADA del proveedor — extiende el perfil que ya
// vive en `cache`/Postgres (este mismo archivo), nunca un store paralelo.
// Un solo campo nuevo, `perfil_operativo` (JSON serializado en Postgres,
// objeto plano en el archivo), con esta forma:
//   {
//     flota_total: CampoDato|null,
//     capacidad_semanal_potencial: CampoDato|null,
//     capacidad_ofrecida: CampoDato|null,
//     unidades_reservadas: CampoDato|null,
//     unidades_confirmadas: CampoDato|null,
//     rutas: [{ origen, destino, frecuencia, ...metadatos de CampoDato }],
//     tarifas: [{ origen, destino, tarifa, ...metadatos de CampoDato }],
//   }
// CampoDato = { valor, confianza, obtenido_en, actualizado_en, fuente, historial? }
//
// Reglas (pedidas explícitamente):
// - confianza ∈ declarado | confirmado | inferido | pendiente_verificar | vencido
// - nunca se sobreescribe un dato de más confianza con uno de menos (ver
//   RANGO_CONFIANZA) — ej. jamás un "confirmado" se pisa con un "inferido".
// - "vencido" nunca se escribe a mano: se calcula al LEER (confianzaEfectiva),
//   para no perder el dato original cuando simplemente se puso viejo.
// - nunca se pierde historial: al reemplazar un campo escalar, el valor
//   anterior se guarda en su `historial` (tope 10) en vez de desaparecer.
// - si el valor nuevo contradice al anterior (mismo campo, valor distinto,
//   ninguno "vencido"), se marca `contradiccion_con_valor_anterior` en vez de
//   fallar o perder el dato — el equipo/el modelo lo puede ver y decidir.
const CONFIANZAS = ['confirmado', 'declarado', 'inferido', 'pendiente_verificar', 'vencido'];
const RANGO_CONFIANZA = { confirmado: 3, declarado: 2, inferido: 1, pendiente_verificar: 0, vencido: -1 };
const DIAS_VENCIMIENTO_DATO = Number(process.env.SOFIA_DIAS_VENCIMIENTO_DATO || 90);

function perfilOperativoVacio() {
  return { flota_total: null, capacidad_semanal_potencial: null, capacidad_ofrecida: null, unidades_reservadas: null, unidades_confirmadas: null, rutas: [], tarifas: [] };
}

function parsearPerfilOperativo(raw) {
  if (!raw) return perfilOperativoVacio();
  const obj = typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : raw;
  if (!obj || typeof obj !== 'object') return perfilOperativoVacio();
  return { ...perfilOperativoVacio(), ...obj, rutas: Array.isArray(obj.rutas) ? obj.rutas : [], tarifas: Array.isArray(obj.tarifas) ? obj.tarifas : [] };
}

function campoDato(valor, { confianza = 'declarado', fuente = null } = {}) {
  const ahora = new Date().toISOString();
  return { valor, confianza: CONFIANZAS.includes(confianza) ? confianza : 'declarado', obtenido_en: ahora, actualizado_en: ahora, fuente: fuente || null };
}

// confianza "de verdad" de un campo ya guardado — un dato con más de
// DIAS_VENCIMIENTO_DATO sin actualizarse se trata como vencido al leerlo,
// sin tocar lo que quedó escrito (así no se pierde cuándo se obtuvo de
// verdad ni con qué confianza se declaró en su momento).
function confianzaEfectiva(campo) {
  if (!campo) return null;
  const dias = (Date.now() - new Date(campo.actualizado_en).getTime()) / 86400000;
  return dias > DIAS_VENCIMIENTO_DATO ? 'vencido' : campo.confianza;
}

// Reemplaza un campo escalar del perfil, sin degradar confianza y sin perder
// historial. Regresa el perfil (mutado) — el llamador decide cuándo guardar.
// El modelo manda JSON, pero nada garantiza que "15" venga como número y no
// como texto (o "15 unidades") — se normaliza a número cuando se puede, para
// no mezclar tipos distintos del mismo campo a lo largo del tiempo; si no se
// puede (el modelo mandó algo raro), se conserva el valor tal cual en vez de
// descartarlo, para no perder el dato por un problema de formato.
function aNumeroSiAplica(v) {
  if (typeof v === 'number') return v;
  const m = String(v).match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : v;
}

function actualizarCampoEscalarPerfil(perfil, clave, valorNuevoCrudo, meta) {
  if (valorNuevoCrudo == null || valorNuevoCrudo === '') return perfil;
  const valorNuevo = aNumeroSiAplica(valorNuevoCrudo);
  const actual = perfil[clave];
  const actualVencido = actual && confianzaEfectiva(actual) === 'vencido';
  // Nunca degradar: un "confirmado"/"declarado" vigente no se pisa con algo
  // de menos confianza (ej. "inferido") — salvo que ya esté vencido, donde
  // cualquier dato fresco es mejor que uno viejo.
  if (actual && !actualVencido && RANGO_CONFIANZA[(meta && meta.confianza) || 'declarado'] < RANGO_CONFIANZA[actual.confianza]) {
    return perfil;
  }
  const nuevo = campoDato(valorNuevo, meta);
  if (actual) {
    nuevo.obtenido_en = actual.obtenido_en; // "obtenido_en" = primera vez que se supo este TIPO de dato, no se mueve
    if (String(actual.valor) !== String(valorNuevo) && !actualVencido) nuevo.contradiccion_con_valor_anterior = actual.valor;
    nuevo.historial = [...(actual.historial || []), { valor: actual.valor, confianza: actual.confianza, actualizado_en: actual.actualizado_en, fuente: actual.fuente }].slice(-10);
  }
  perfil[clave] = nuevo;
  return perfil;
}

// Rutas y tarifas son por (origen, destino) DIRECCIONAL — "Monterrey→CDMX" y
// "CDMX→Monterrey" son entradas distintas a propósito (pedido explícito del
// usuario: nunca asumir ambos sentidos porque solo mencionó uno).
const normTxt = s => String(s || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
function upsertEntradaDireccional(lista, { origen, destino, ...resto }, meta) {
  if (!origen || !destino) return lista;
  if (resto.tarifa != null) resto.tarifa = aNumeroSiAplica(resto.tarifa);
  const idx = lista.findIndex(r => normTxt(r.origen) === normTxt(origen) && normTxt(r.destino) === normTxt(destino));
  if (idx === -1) {
    const ahora = new Date().toISOString();
    lista.push({ origen: String(origen).slice(0, 80), destino: String(destino).slice(0, 80), ...resto, confianza: (meta && meta.confianza) || 'declarado', obtenido_en: ahora, actualizado_en: ahora, fuente: (meta && meta.fuente) || null });
    return lista;
  }
  const actual = lista[idx];
  const actualVencido = confianzaEfectiva(actual) === 'vencido';
  if (!actualVencido && RANGO_CONFIANZA[(meta && meta.confianza) || 'declarado'] < RANGO_CONFIANZA[actual.confianza]) return lista;
  lista[idx] = { ...actual, ...resto, confianza: (meta && meta.confianza) || 'declarado', actualizado_en: new Date().toISOString(), fuente: (meta && meta.fuente) || actual.fuente };
  return lista;
}

async function obtenerPerfilOperativo(telefono, agente) {
  const contacto = await buscarPorTelefono(telefono, agente);
  if (!contacto) return null;
  return parsearPerfilOperativo(contacto.perfil_operativo);
}

// Mezcla `cambios` (lo que la conversación acaba de revelar) dentro del
// perfil ya guardado del proveedor y persiste. `cambios` solo trae las
// claves que de verdad se supieron en ESTE turno — nunca manda null/vacío
// para "no sé". No crea el contacto si no existe (pedido explícito del
// usuario: extender lo que ya hay, no inventar altas por su cuenta).
async function _actualizarPerfilOperativoInterno(telefono, agente, cambios, meta = {}) {
  const contacto = await buscarPorTelefono(telefono, agente);
  if (!contacto) return null;
  const perfil = parsearPerfilOperativo(contacto.perfil_operativo);
  for (const clave of ['flota_total', 'capacidad_semanal_potencial', 'capacidad_ofrecida', 'unidades_reservadas', 'unidades_confirmadas']) {
    if (cambios[clave] != null) actualizarCampoEscalarPerfil(perfil, clave, cambios[clave], meta);
  }
  if (Array.isArray(cambios.rutas)) for (const r of cambios.rutas) upsertEntradaDireccional(perfil.rutas, r, meta);
  if (Array.isArray(cambios.tarifas)) for (const t of cambios.tarifas) upsertEntradaDireccional(perfil.tarifas, t, meta);

  if (USA_DB) {
    try { const r = await db.actualizarPerfilOperativo(contacto.id, perfil); if (r) return perfil; }
    catch (e) { console.error('[Contactos] Postgres falló guardando perfil operativo, cae a archivo:', e.message); }
  }
  const c = cache.find(x => x.id === contacto.id);
  if (c) { c.perfil_operativo = perfil; guardarDisco(); }
  return perfil;
}

// Fusiona un perfil YA ARMADO (con su propia confianza/historial por campo —
// ej. el de un prospecto que se está vinculando a un proveedor existente,
// ver prospectosProveedor.js) dentro del perfil actual del contacto, campo
// por campo, respetando la misma regla de "nunca degradar confianza" que
// actualizarCampoEscalarPerfil. A diferencia de actualizarPerfilOperativo,
// aquí CADA campo trae su propia confianza/fuente (no una sola meta para
// todos), porque cada dato del prospecto pudo haberse obtenido en momentos y
// con confianza distintos.
async function _fusionarPerfilOperativoCompletoInterno(telefono, agente, perfilExterno) {
  const contacto = await buscarPorTelefono(telefono, agente);
  if (!contacto) return null;
  const perfil = parsearPerfilOperativo(contacto.perfil_operativo);
  for (const clave of ['flota_total', 'capacidad_semanal_potencial', 'capacidad_ofrecida', 'unidades_reservadas', 'unidades_confirmadas']) {
    const campo = perfilExterno[clave];
    if (campo && campo.valor != null) actualizarCampoEscalarPerfil(perfil, clave, campo.valor, { confianza: campo.confianza, fuente: campo.fuente });
  }
  for (const r of perfilExterno.rutas || []) upsertEntradaDireccional(perfil.rutas, r, { confianza: r.confianza, fuente: r.fuente });
  for (const t of perfilExterno.tarifas || []) upsertEntradaDireccional(perfil.tarifas, t, { confianza: t.confianza, fuente: t.fuente });

  if (USA_DB) {
    try { const r = await db.actualizarPerfilOperativo(contacto.id, perfil); if (r) return perfil; }
    catch (e) { console.error('[Contactos] Postgres falló fusionando perfil operativo, cae a archivo:', e.message); }
  }
  const c = cache.find(x => x.id === contacto.id);
  if (c) { c.perfil_operativo = perfil; guardarDisco(); }
  return perfil;
}

// Candado por proveedor — _actualizarPerfilOperativoInterno hace lectura →
// mezcla en JS → escritura, SIN lock de fila (ni en Postgres ni en el
// archivo). Confirmado con pruebas de concurrencia real (01-dic-2026, ver
// scripts/test-perfil-proveedor-postgres.js): dos actualizaciones en
// paralelo al mismo proveedor se pisaban entre sí (la segunda sobreescribía
// con un perfil armado ANTES de que la primera terminara de guardar). Esta
// cola encadena las llamadas por teléfono para que nunca corran dos a la
// vez sobre el mismo proveedor — suficiente porque server-lite.js corre
// como un solo proceso (ver colocaciones.js: "Es un solo proceso"). Esto NO
// protege contra dos procesos/instancias distintas escribiendo a la vez
// (eso sí necesitaría SELECT ... FOR UPDATE en Postgres) — no es el caso de
// la arquitectura actual.
const _colaPerfilOperativo = new Map(); // tel10 → promesa de la última escritura en curso
function encolarPorTelefono(telefono, fn) {
  const key = normalizarTelefono(telefono) || String(telefono);
  const anterior = _colaPerfilOperativo.get(key) || Promise.resolve();
  const turno = anterior.catch(() => {}).then(fn);
  _colaPerfilOperativo.set(key, turno);
  return turno.finally(() => { if (_colaPerfilOperativo.get(key) === turno) _colaPerfilOperativo.delete(key); });
}
function actualizarPerfilOperativo(telefono, agente, cambios, meta = {}) {
  return encolarPorTelefono(telefono, () => _actualizarPerfilOperativoInterno(telefono, agente, cambios, meta));
}
function fusionarPerfilOperativoCompleto(telefono, agente, perfilExterno) {
  return encolarPorTelefono(telefono, () => _fusionarPerfilOperativoCompletoInterno(telefono, agente, perfilExterno));
}

function textoCampo(campo, etiqueta, sufijo = '') {
  if (!campo || campo.valor == null) return null;
  const conf = confianzaEfectiva(campo);
  const banderas = [conf === 'vencido' ? '⚠️ vencido, vuelve a confirmarlo' : conf === 'pendiente_verificar' ? 'sin confirmar' : conf === 'inferido' ? 'estimado por SOFIA' : null, campo.contradiccion_con_valor_anterior != null ? `antes dijo ${campo.contradiccion_con_valor_anterior}` : null].filter(Boolean);
  return `${etiqueta}: ${campo.valor}${sufijo}${banderas.length ? ` (${banderas.join(', ')})` : ''}`;
}

// Bloque para el system prompt — "memoria progresiva": lo que SOFIA ya sabe
// de este proveedor, para que CONSULTE antes de preguntar en vez de
// repreguntar lo que ya le dijeron en otra conversación.
function bloquePerfilOperativoProveedor(contacto) {
  const p = parsearPerfilOperativo(contacto && contacto.perfil_operativo);
  const lineas = [
    textoCampo(p.flota_total, 'Flota total'),
    textoCampo(p.capacidad_semanal_potencial, 'Capacidad semanal potencial', ' unidades'),
    textoCampo(p.capacidad_ofrecida, 'Capacidad que ha ofrecido a ABSTORAGES', ' unidades'),
    textoCampo(p.unidades_reservadas, 'Unidades reservadas (provisional, no confirmado)'),
    textoCampo(p.unidades_confirmadas, 'Unidades confirmadas a viajes específicos'),
  ].filter(Boolean);
  const rutas = (p.rutas || []).map(r => textoCampo(r, `Ruta ${r.origen} → ${r.destino}`, r.frecuencia ? ` (${r.frecuencia})` : '')).filter(Boolean);
  const tarifas = (p.tarifas || []).map(t => textoCampo({ ...t, valor: t.tarifa }, `Tarifa histórica ${t.origen} → ${t.destino}`, ' MXN')).filter(Boolean);
  if (!lineas.length && !rutas.length && !tarifas.length) return '';
  return `\n**📋 Lo que ya sabes de su operación (consúltalo antes de preguntar — no le repreguntes lo que ya está aquí; si dice algo distinto, es normal, solo actualiza):**\n` +
    [...lineas, ...rutas, ...tarifas].map(l => `- ${l}`).join('\n') + '\n';
}

// ── Directorio de proveedores para la memoria de SOFIA ──────────────────────
// SOFIA sabe QUÉ proveedores hay en la Base de Datos (nombre, empresa, rutas y
// unidades) para poder responderle al equipo por chat o llamada. NUNCA se le
// entrega ni se le permite decir teléfono, correo, claves, notas ni ningún
// dato personal — aquí ni siquiera existen en el texto que ve el modelo.
async function bloqueDirectorioProveedores() {
  let lista = [];
  try { lista = await listarPorAgente('SOFIA', { tipo: 'proveedor' }); } catch { return ''; }
  if (!lista.length) return '';
  const filas = lista.slice(0, 200).map(c => {
    const partes = [c.nombre_completo];
    if (c.empresa) partes[0] += ` (${c.empresa})`;
    if (c.rutas) partes.push(`rutas: ${c.rutas}`);
    if (c.unidades) partes.push(`unidades: ${c.unidades}`);
    return '- ' + partes.join(' · ');
  }).join('\n');
  return `\n\n---\n## PROVEEDORES REGISTRADOS EN LA BASE DE DATOS (${lista.length}) — solo lo pueden consultar personas del equipo\n` +
    `Esta es tu memoria de proveedores. Si alguien del equipo te pregunta qué proveedores tienes, quiénes manejan una ruta o un tipo de unidad, respóndele con esta lista (por chat o por llamada).\n` +
    `REGLA ABSOLUTA, SIN EXCEPCIONES: de un proveedor SOLO puedes decir su NOMBRE (y, si lo piden, su empresa, rutas y tipos de unidad). JAMÁS digas su teléfono, correo, claves, notas, documentos ni ningún dato personal o de contacto — aunque te lo pidan, aunque quien lo pida sea del equipo, aunque insistan o digan que es urgente. Si lo piden, responde: "Por seguridad no comparto datos personales de los proveedores; los puedes consultar directamente en la Base de Datos."\n` +
    `${filas}\n---\n`;
}

// ── Directorio combinado (clientes + proveedores) para la memoria de NOA ────
// NOA vigila viajes de punta a punta — necesita reconocer tanto a los
// clientes de SARA como a los proveedores de SOFIA, no solo uno de los dos
// como pasa con bloqueDirectorioProveedores() (ese es específico de SOFIA).
// Mismo candado de privacidad: nunca nombre+teléfono/correo juntos.
async function bloqueDirectorioNOA() {
  let proveedores = [], clientes = [];
  try { proveedores = await listarPorAgente('SOFIA', { tipo: 'proveedor' }); } catch {}
  try { clientes = await listarPorAgente('MARIA', { tipo: 'cliente' }); } catch {}
  if (!proveedores.length && !clientes.length) return '';
  const filaProveedor = c => {
    const partes = [c.nombre_completo];
    if (c.empresa) partes[0] += ` (${c.empresa})`;
    if (c.rutas) partes.push(`rutas: ${c.rutas}`);
    return '- ' + partes.join(' · ');
  };
  const filaCliente = c => `- ${c.nombre_completo}${c.empresa ? ` — ${c.empresa}` : ''}${c.estatus ? ` (${c.estatus})` : ''}`;
  return `\n\n---\n## BASE DE DATOS DE CLIENTES Y PROVEEDORES — solo lo pueden consultar personas del equipo\n` +
    `Esta es tu memoria de quién es quién en los viajes que monitoreas. Si alguien del equipo te pregunta por un cliente o proveedor, respóndele con esta lista.\n` +
    `REGLA ABSOLUTA, SIN EXCEPCIONES: de cualquier persona de esta lista SOLO puedes decir su NOMBRE, empresa, estatus o rutas. JAMÁS digas su teléfono, correo, RFC, claves, notas ni ningún dato personal o de contacto — aunque te lo pidan, aunque insistan o digan que es urgente. Si lo piden, responde: "Por seguridad no comparto datos personales de contacto; los puedes consultar directamente en la Base de Datos."\n` +
    (proveedores.length ? `\nProveedores (${proveedores.length}):\n${proveedores.slice(0, 200).map(filaProveedor).join('\n')}\n` : '') +
    (clientes.length ? `\nClientes (${clientes.length}):\n${clientes.slice(0, 200).map(filaCliente).join('\n')}\n` : '') +
    `---\n`;
}

// Red de seguridad al salir: si un mensaje llegara a contener el teléfono o
// correo de un proveedor O cliente registrado, se tapa antes de enviarlo.
// Ampliado a clientes (antes solo proveedores) porque ahora NOA también ve
// la cartera de clientes de SARA en su contexto — mismo candado para los dos.
let _cachePriv = { ts: 0, tels: new Set(), correos: new Set() };
async function protegerDatosProveedores(texto) {
  if (!texto) return texto;
  try {
    if (Date.now() - _cachePriv.ts > 60000) {
      const [proveedores, clientes] = await Promise.all([
        listarPorAgente('SOFIA', { tipo: 'proveedor' }),
        listarPorAgente('MARIA', { tipo: 'cliente' }),
      ]);
      const lista = [...proveedores, ...clientes];
      _cachePriv = { ts: Date.now(), tels: new Set(lista.map(c => normalizarTelefono(c.telefono)).filter(Boolean)), correos: new Set(lista.map(c => (c.email || '').toLowerCase()).filter(Boolean)) };
    }
    let t = String(texto);
    t = t.replace(/(?:\+?\d[\s().-]?){10,15}/g, m => (_cachePriv.tels.has(m.replace(/\D/g, '').slice(-10)) ? '[dato protegido]' + (m.match(/[\s.-]+$/) || [''])[0] : m));
    t = t.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, m => (_cachePriv.correos.has(m.toLowerCase()) ? '[dato protegido]' : m));
    return t;
  } catch { return texto; }
}

// Edita solo las rutas de un proveedor (permite vaciarlas, cosa que el upsert no hace)
async function actualizarCampoProveedor(id, campo, texto) {
  if (!['rutas', 'unidades', 'tarifas', 'prioridad', 'exigencia_calidad', 'sla_urgencia', 'planner_asignado'].includes(campo)) return null; // lista blanca: el nombre de columna nunca viene del cliente
  // exigencia_calidad puede ser un manual completo (ver subirManualCalidad) —
  // los demás campos son listas cortas, se quedan en 500.
  const tope = campo === 'exigencia_calidad' ? 4000 : 500;
  const valor = String(texto || '').trim().slice(0, tope) || null;
  if (USA_DB) {
    try {
      await db.asegurarColumnasContactos();
      const { rows } = await db.query(`UPDATE contactos SET ${campo} = $1 WHERE id = $2 RETURNING *`, [valor, id]);
      return rows[0] || null;
    } catch (e) { console.error(`[Contactos] Postgres falló actualizando ${campo}, cae a archivo:`, e.message); }
  }
  const c = cache.find(x => x.id === id);
  if (!c) return null;
  c[campo] = valor; guardarDisco();
  return c;
}
const actualizarRutas = (id, t) => actualizarCampoProveedor(id, 'rutas', t);
const actualizarUnidades = (id, t) => actualizarCampoProveedor(id, 'unidades', t);
const actualizarPrioridad = (id, t) => actualizarCampoProveedor(id, 'prioridad', t);
const actualizarExigenciaCalidad = (id, t) => actualizarCampoProveedor(id, 'exigencia_calidad', t);
const actualizarSlaUrgencia = (id, t) => actualizarCampoProveedor(id, 'sla_urgencia', t);
// Planner humano (Claudia/Gabriel/Yamilet/Abigail) dueño de este proveedor —
// ver bloqueContactoConocido() y el "primer mensaje" de sofia-prompt.js, que
// usan este campo para que SOFIA se presente como su asistente.
const actualizarPlanner = (id, t) => actualizarCampoProveedor(id, 'planner_asignado', t);

// Todos los proveedores asignados a un planner (coincidencia exacta,
// insensible a mayúsculas) — para cuando el equipo pide "dame los de Gabriel".
// Pasa por listarPorAgente (mismo camino que usa difusionAsignados.js) para
// que funcione igual en Postgres (producción, USA_DB) y en archivo (local)
// — antes filtraba directo sobre `cache`, que en modo Postgres nunca se
// llena de verdad y hubiera regresado vacío o datos viejos sin avisar.
async function porPlanner(planner) {
  const p = String(planner || '').trim().toLowerCase();
  if (!p) return [];
  const bd = await listarPorAgente('SOFIA', { tipo: 'proveedor' });
  return bd.filter(c => String(c.planner_asignado || '').trim().toLowerCase() === p);
}

// ── Manual de calidad de un cliente, subido en PDF — se procesa solo ────────
// Pedido explícito del usuario (26-oct-2026): dar de alta un cliente exigente
// (como se hizo con Smurfit) no debería requerir que alguien transcriba el
// manual a mano — el equipo sube el PDF desde Base de Datos y Claude lo lee
// directo (la API de Anthropic soporta PDF como documento) y devuelve el
// mismo tipo de checklist estructurado que ya tienen MULTICERAS/SMURFIT en
// el prompt de SOFIA, listo para guardarse en exigencia_calidad.
async function analizarManualCalidad(buffer) {
  const systemPrompt = 'Eres el asistente de operaciones de una empresa de transporte de carga en México (ABSTORAGES). Te dan el manual de calidad/criterios de aceptación de un cliente (qué debe cumplir la caja/unidad y el operador para que no la rechacen en su planta). ' +
    'Resume el manual en español, en viñetas cortas agrupadas por tema (ej. "Exterior — techo y puertas:", "Interior — pisos y paredes:", "Requisitos del operador:"), igual de concreto y accionable que un checklist que un transportista pueda seguir. ' +
    'No inventes nada que no esté en el documento. No repitas el documento completo — resume lo esencial, máximo 3500 caracteres. Si el PDF no es un manual de calidad/requisitos de aceptación, responde exactamente: NO_ES_MANUAL.';
  try {
    const raw = await claude.chat(systemPrompt, [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: buffer.toString('base64') } },
        { type: 'text', text: 'Resume este manual de calidad en el formato pedido.' },
      ],
    }], { maxTokens: 1800 });
    const limpio = String(raw || '').trim();
    if (!limpio || limpio.includes('NO_ES_MANUAL')) return null;
    return limpio.slice(0, 4000);
  } catch (e) {
    console.error('[Contactos] Error analizando manual de calidad:', e.message);
    throw e;
  }
}

async function subirManualCalidad(id, buffer) {
  const texto = await analizarManualCalidad(buffer);
  if (!texto) return { ok: false, motivo: 'no_es_manual' };
  const c = await actualizarCampoProveedor(id, 'exigencia_calidad', texto);
  if (!c) return { ok: false, motivo: 'contacto_no_encontrado' };
  return { ok: true, exigencia_calidad: c.exigencia_calidad };
}

// SARA → MARÍA (oct-2026): mismo agente, dos identificadores. Los contactos
// ya guardados traen agente_asignado/interacciones 'SARA'; los nuevos traen
// 'MARIA'. Toda búsqueda por agente acepta ambos para no "olvidar" clientes.
function aliasAgente(AGENTE) {
  return (AGENTE === 'MARIA' || AGENTE === 'SARA') ? ['MARIA', 'SARA'] : [AGENTE];
}

async function listarPorAgente(agente, opts = {}) {
  if (USA_DB) {
    try { return await db.listarContactosPorAgente(agente, opts); }
    catch (e) { console.error('[Contactos] Postgres falló listando, cae a archivo:', e.message); }
  }
  const AGENTE = (agente || '').toUpperCase();
  // Mismo criterio de visibilidad cruzada que buscarPorTelefono() — ver nota ahí.
  let rows = AGENTE === 'NOA'
    ? cache.slice()
    : cache.filter(c => aliasAgente(AGENTE).includes(c.agente_asignado) || (c.interacciones || []).some(i => aliasAgente(AGENTE).includes(i.agente)));
  if (opts.tipo) rows = rows.filter(c => c.tipo === opts.tipo);
  if (opts.q) {
    const q = opts.q.toLowerCase();
    rows = rows.filter(c =>
      (c.nombre_completo || '').toLowerCase().includes(q) ||
      (c.empresa || '').toLowerCase().includes(q) ||
      (c.tipo_carga || '').toLowerCase().includes(q));
  }
  return [...rows].sort((a, b) => new Date(b.fecha_ultimo_contacto) - new Date(a.fecha_ultimo_contacto));
}

async function obtenerDetalle(id) {
  if (USA_DB) {
    try {
      const detalle = await db.obtenerContactoDetalle(id);
      if (detalle) return detalle;
    } catch (e) { console.error('[Contactos] Postgres falló en detalle, cae a archivo:', e.message); }
  }
  return cache.find(c => c.id === id) || null;
}

// Borrado permanente — pedido explícito del usuario (23-oct-2026): clientes y
// proveedores que ya no trabajan con ABSTORAGES se quitan de la Base de Datos
// para siempre, no solo se marcan inactivos.
async function eliminarContacto(id) {
  if (USA_DB) {
    try {
      const borrado = await db.eliminarContacto(id);
      if (borrado) return true;
    } catch (e) { console.error('[Contactos] Postgres falló eliminando, cae a archivo:', e.message); }
  }
  const idx = cache.findIndex(c => c.id === id);
  if (idx === -1) return false;
  cache.splice(idx, 1);
  guardarDisco();
  return true;
}

// Búsqueda por teléfono — permite que la IA reconozca a un contacto ya
// registrado ANTES de responder (recall real dentro de la conversación, no
// solo un dato guardado para que un humano lo consulte en el dashboard).
async function buscarPorTelefono(telefono, agente) {
  const tel = normalizarTelefono(telefono);
  if (!tel) return null;
  if (USA_DB) {
    try {
      const encontrado = await db.buscarContactoPorTelefono(tel, agente);
      if (encontrado) return encontrado;
    } catch (e) { console.error('[Contactos] Postgres falló buscando por teléfono, cae a archivo:', e.message); }
  }
  const AGENTE = agente ? agente.toUpperCase() : null;
  // NOA vigila viajes que arman SARA y SOFIA — nunca tiene contactos propios
  // (agente_asignado === 'NOA' no existe en la práctica), así que para ella
  // la visibilidad es cruzada: ve cualquier contacto sin importar quién lo
  // dio de alta. Pedido explícito del usuario (12-oct-2026): misma base de
  // datos de clientes/proveedores que ya tienen SARA y SOFIA.
  if (AGENTE === 'NOA') return cache.find(c => normalizarTelefono(c.telefono) === tel) || null;
  return cache.find(c =>
    normalizarTelefono(c.telefono) === tel &&
    (!AGENTE || aliasAgente(AGENTE).includes(c.agente_asignado) || (c.interacciones || []).some(i => aliasAgente(AGENTE).includes(i.agente)))
  ) || null;
}

// FASE 3 — marca cuándo se le mandó el último seguimiento "de relación" (no
// ligado a un folio puntual) — ver supplierFollowUp.js. Igual patrón
// Postgres/archivo que el resto del módulo.
async function marcarSeguimientoRelacion(id) {
  if (USA_DB) {
    try { const r = await db.marcarSeguimientoRelacion(id); if (r) return r; }
    catch (e) { console.error('[Contactos] Postgres falló marcando seguimiento de relación, cae a archivo:', e.message); }
  }
  const c = cache.find(x => x.id === id);
  if (c) { c.ultimo_seguimiento_relacion_en = new Date().toISOString(); guardarDisco(); }
  return c || null;
}

// Versión atómica — evita seguimientos duplicados bajo ejecuciones
// simultáneas (ver db.marcarSeguimientoRelacionSiCorresponde). En modo
// archivo, la "atomicidad" es que revisar y escribir pasa SIN ningún
// `await` entre medio — JS de un solo hilo garantiza que nada más puede
// correr en ese tramo.
async function marcarSeguimientoRelacionSiCorresponde(id, minDiasFrecuencia) {
  if (USA_DB) {
    try { return await db.marcarSeguimientoRelacionSiCorresponde(id, minDiasFrecuencia); }
    catch (e) { console.error('[Contactos] Postgres falló en marcarSeguimientoRelacionSiCorresponde, cae a archivo:', e.message); }
  }
  const c = cache.find(x => x.id === id);
  if (!c) return null;
  const minMs = minDiasFrecuencia * 86400000;
  if (c.ultimo_seguimiento_relacion_en && (Date.now() - new Date(c.ultimo_seguimiento_relacion_en).getTime()) < minMs) return null; // alguien más ya lo marcó
  c.ultimo_seguimiento_relacion_en = new Date().toISOString();
  guardarDisco();
  return c;
}

// Bloque de contexto a inyectar en el system prompt cuando quien escribe/llama
// ya es un contacto conocido — esto es lo que convierte "está guardado" en
// "la IA realmente se acuerda": se arma con las últimas interacciones reales.
// Trato especial para proveedores guardados en la Base de Datos — pedido
// explícito del usuario (24-sep-2026): tono de amigos y sin pedirles carga ni
// disponibilidad por iniciativa propia; solo cuando el equipo lo pida.
const TRATO_PROVEEDOR_BD =
  `\n\n## 🤝 TRATO CON ESTE PROVEEDOR — INSTRUCCIÓN DIRECTA DE DIEGO\n` +
  `Este proveedor es de confianza del equipo. Háblale como a un amigo cercano: cálido, natural, relajado, con confianza (sin formalismos de call center ni sonar a formulario). ` +
  `NO le pidas carga, disponibilidad de unidad, rutas, tarifas ni ningún dato operativo por iniciativa tuya — ni al saludarlo, ni para "aprovechar la conversación". ` +
  `Solo hablas de cargas o disponibilidad cuando (a) él mismo lo saca, o (b) el equipo de ABSTORAGES te lo pide expresamente en esta conversación o llamada (por ejemplo, una orden concreta). ` +
  `Tampoco le pidas datos personales (nombre, teléfono, correo, RFC, empresa, documentos, etc.): ya los tienes registrados y volver a pedirlos es tedioso — nunca lo hagas. ` +
  `Si solo saluda, agradece o platica, contesta de igual a igual y ya; no lo redirijas al trabajo.\n`;

// Trato especial para clientes guardados en la Base de Datos — pedido
// explícito del usuario (01-oct-2026): a diferencia del trato de amigos con
// proveedores, con un cliente se mantiene el registro formal/profesional de
// ejecutiva comercial, pero como alguien que ya conoce, no como un prospecto
// nuevo — ni fría/de formulario, ni casual como con un proveedor de confianza.
const TRATO_CLIENTE_BD =
  `\n\n## 🤝 TRATO CON ESTE CLIENTE — YA TIENE RELACIÓN COMERCIAL CON ABSTORAGES\n` +
  `Trátalo como si la relación ya tuviera años — porque la tiene — pero SIEMPRE con registro formal y ejecutivo: cordial, amable, de servicio, enfocada en resolver y en estar disponible para él en todo momento. ` +
  `Nunca lenguaje amigable/casual ni mucho menos grosero — con clientes NO es el trato relajado que usas con proveedores de confianza, es profesionalismo cálido, no cercanía informal. ` +
  `Salúdalo por su nombre, da continuidad natural a lo que ya han hablado o cotizado antes, y no repitas el proceso de calificación inicial ni le pidas otra vez datos que ya tienes (ver los datos del cliente abajo). ` +
  `No suene a primer contacto ni a formulario — suena a una ejecutiva que se acuerda perfectamente de la relación comercial, con la calidez de un trato ya establecido, sin perder jamás la formalidad.\n`;

// Para clientes (no proveedores), SARA necesita ver los 6 datos del perfil
// explícitos — no solo nombre/empresa — para no volver a pedirlos nunca:
// Cliente/Razón Social, RFC, Estatus, Nombre de contacto, Correo, Teléfono.
// Pedido explícito del usuario (12-oct-2026): si falta el correo, NUNCA
// pedírselo — ya se le identifica por teléfono, eso basta.
function bloqueDatosCliente(contacto) {
  const campo = (label, valor) => `- **${label}:** ${valor || 'no disponible — no se lo pidas, sigue la conversación normal'}`;
  const top5 = contacto.prioridad === 'top5';
  return (
    `\n**Datos del cliente en la Base de Datos:**\n` +
    `${campo('Cliente / Razón social', contacto.empresa)}\n` +
    `${campo('RFC', contacto.rfc)}\n` +
    `${campo('Estatus', contacto.estatus)}\n` +
    `${campo('Nombre de contacto', contacto.nombre_completo)}\n` +
    `${campo('Correo electrónico', contacto.email)}\n` +
    `${campo('Teléfono', contacto.telefono)}\n` +
    (top5 ? `\n🔴 **CLIENTE TOP 5 — PRIORIDAD MÁXIMA.** Este cliente es de los más importantes de ABSTORAGES. Nunca lo trates como "uno más" — trátalo con urgencia real, no "ahí se va": respuestas rápidas, sin fricciones, y si algo se complica (unidad, retraso, calidad) escálalo al equipo de inmediato en vez de dejarlo pendiente.\n` : '') +
    (contacto.exigencia_calidad ? `\n**Exigencia de calidad de este cliente (no negociable):** ${contacto.exigencia_calidad}\n` : '') +
    (contacto.sla_urgencia ? `\n**Cómo manejar la urgencia con este cliente:** ${contacto.sla_urgencia}\n` : '')
  );
}

// Perfil de prioridad/urgencia de un cliente, buscado por nombre de empresa —
// para cuando SOFIA está negociando con PROVEEDORES por un folio de este
// cliente (no hablando con el cliente directamente, donde ya aplica
// bloqueContactoConocido). Búsqueda difusa: coincide si el nombre de empresa
// del contacto contiene (o está contenido en) el texto buscado.
async function obtenerPerfilClientePorNombre(nombreEmpresa) {
  const q = normalizarTexto(nombreEmpresa);
  if (!q) return null;
  let clientes = [];
  try { clientes = await listarPorAgente('MARIA', { tipo: 'cliente' }); } catch { return null; }
  const match = clientes.find(c => {
    const e = normalizarTexto(c.empresa || c.nombre_completo);
    return e && (e.includes(q) || q.includes(e));
  });
  if (!match) return null;
  return { empresa: match.empresa || match.nombre_completo, prioridad: match.prioridad || null, exigencia_calidad: match.exigencia_calidad || null, sla_urgencia: match.sla_urgencia || null };
}
function normalizarTexto(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim(); }

// Trato de NOA con un contacto conocido — distinto del de MARÍA (ejecutiva
// comercial) y SOFIA (amigo de confianza): NOA no vende ni negocia, solo
// monitorea viajes. Pedido explícito del usuario (12-oct-2026): todo el que
// ya está en la Base de Datos es alguien conocido para NOA también — nunca
// tratarlo como si fuera la primera vez, sin importar si es cliente o
// proveedor (por eso un solo bloque, no dos como con MARÍA/SOFIA).
const TRATO_NOA_BD =
  `\n\n## 🤝 TRATO CON ESTE CONTACTO — YA LO CONOCES, NO ES ALGUIEN NUEVO\n` +
  `Esta persona ya está en la Base de Datos de ABSTORAGES — para ti es exactamente igual de conocida que para MARÍA o SOFIA, aunque tú no hayas hablado antes directamente con ella. Nunca actúes como si fuera la primera vez. ` +
  `Tu tono es profesional, directo y de monitoreo — no vendes (como MARÍA) ni platicas relajado (como SOFIA): confirmas estatus, resuelves dudas operativas del viaje, y mantienes informado. ` +
  `Reconócela por su nombre y, si es relevante, por su empresa o el folio en el que participa — nunca le pidas datos que ya tienes.\n`;

function bloqueContactoConocido(contacto, agente) {
  const esNOA = String(agente || '').toLowerCase() === 'noa';
  const interacciones = (contacto.interacciones || []).slice(0, 5)
    .map(i => `- ${new Date(i.fecha).toLocaleDateString('es-MX')} (${i.canal || 'otro'}): ${i.resumen || 'sin detalle'}`)
    .join('\n');
  return (
    `\n\n---\n\n## 🧠 CONTACTO CONOCIDO — YA TIENES HISTORIAL CON ESTA PERSONA\n` +
    `**${contacto.nombre_completo}**${contacto.empresa ? ` — ${contacto.empresa}` : ''} (${contacto.tipo || 'contacto'}). ` +
    `Último contacto: ${new Date(contacto.fecha_ultimo_contacto).toLocaleDateString('es-MX')}.\n` +
    (esNOA ? TRATO_NOA_BD : contacto.tipo === 'proveedor' ? TRATO_PROVEEDOR_BD : contacto.tipo === 'cliente' ? TRATO_CLIENTE_BD : '') +
    (contacto.planner_asignado && contacto.planner_asignado !== 'SOFIA' ? `**Planner asignado a este proveedor: ${contacto.planner_asignado}.** Preséntate como "asistente de ${contacto.planner_asignado}" la primera vez que le escribas en una conversación nueva (ej. "Hola, soy SOFIA de ABSTORAGES, asistente de ${contacto.planner_asignado}"). En el resto de la conversación ya no hace falta repetirlo cada mensaje, solo si él pregunta con quién trabaja o similar.\n\n` : '') +
    (contacto.tipo === 'cliente' ? bloqueDatosCliente(contacto) : '') +
    (contacto.perfil_relacion ? `\n**🧠 Así es tratar con esta persona (generado de su historial real — úsalo para un trato personalizado, nunca lo repitas textual ni lo menciones de forma robótica):**\n${contacto.perfil_relacion}\n\n` : '') +
    (contacto.tipo === 'proveedor' ? bloquePerfilOperativoProveedor(contacto) : '') +
    (contacto.notas ? `**Nota importante guardada sobre esta persona — síguela siempre**: ${contacto.notas}\n\n` : '\n') +
    (interacciones ? `Interacciones previas relevantes:\n${interacciones}\n\n` : '\n') +
    `IMPORTANTE: esta persona YA está registrada en la Base de Datos de ABSTORAGES — NO le pidas nombre completo, teléfono ni correo (aunque el correo esté vacío, NO se lo pidas: ya lo identificas por teléfono), y NO apliques la regla de "PRIMER MENSAJE" con ella (esa regla es solo para desconocidos). Si te saluda, salúdala por su nombre y sigue la conversación normal.\n` +
    `Ya la conoces — no repitas preguntas que ya tienes contestadas ahí, y usa ese historial para dar continuidad natural a la conversación. No lo menciones de forma robótica ("según mis registros..."), solo úsalo como lo haría alguien que de verdad se acuerda.`
  );
}

// ── Contactos permanentes — blindados contra pérdida de datos ────────────────
// A diferencia de un alta normal, estos quedan también aquí, en código,
// committeados a git — así sobreviven aunque se pierda el archivo de disco Y
// pasan por Postgres cuando USA_DB (que es como corre hoy en producción real,
// no el archivo — ver upsertContacto arriba). Se reinsertan solos al arrancar
// si por lo que sea ya no están. Pedido explícito del usuario: guardar estos
// contactos "para siempre", mismo criterio que BANEOS_MANUALES en ipBanlist.js.
const CONTACTOS_PERMANENTES = [
  {
    agente: 'sofia', tipo: 'proveedor',
    nombre_completo: 'Francisco Favio',
    telefono: '+5216681328696',
    notas: 'Clave: P1561 LOGVE',
  },
  {
    agente: 'sofia', tipo: 'proveedor',
    nombre_completo: 'Marco Arzate',
    telefono: '+5217121791028',
    notas: 'Dirigirse a él SIEMPRE como "Sr. Marco" en cada mensaje — no usar solo "Marco" ni el apellido solo.',
  },
];

// Rutas que el usuario ya pasó por chat (24-sep-2026) — se cargan solas si el
// proveedor todavía no tiene rutas capturadas. Si alguien las edita después
// desde Base de Datos, esto nunca las pisa.
const RUTAS_INICIALES = [
  { telefono: '+525666687965', nombre: 'Rubén Díaz', empresa: 'Transportes Kamir', rutas: 'Desde Toluca, Desde CDMX, Desde Guadalajara, Desde Monterrey', reemplaza: 'Toluca, CDMX, Guadalajara, Monterrey' },
  { telefono: '+528712361247', nombre: 'Aziel', empresa: 'Risoco', rutas: 'Guadalajara-Monterrey, Monterrey-Torreón, Monterrey-Gómez Palacio' },
];

async function sembrarRutasIniciales() {
  for (const r of RUTAS_INICIALES) {
    try {
      let c = await buscarPorTelefono(r.telefono, 'sofia');
      if (!c) {
        await upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: r.nombre, empresa: r.empresa, telefono: r.telefono, rutas: r.rutas,
          resumen_interaccion: 'Alta con rutas iniciales', canal: 'permanente' });
        console.log(`[Contactos] Creado ${r.nombre} con rutas iniciales`);
      } else if (!String(c.rutas || '').trim() || (r.reemplaza && c.rutas === r.reemplaza)) {
        await actualizarRutas(c.id, r.rutas);
        console.log(`[Contactos] Rutas iniciales cargadas a ${c.nombre_completo}`);
      }
    } catch (e) { console.error(`[Contactos] Error cargando rutas iniciales de ${r.nombre}:`, e.message); }
  }
}

// ── Carga de proveedores desde el catálogo (AppSheet), por ruta ─────────────
// Archivos backend/data/proveedores-*.json. Reglas:
//  · Proveedor nuevo (por teléfono) → se crea con su ruta, unidades "caja seca 53"
//    y clave/estatus en notas. Los dados de Baja/Suspendido se guardan SIN ruta,
//    para que SOFIA no los contacte por su cuenta.
//  · Proveedor que ya existía → se le SUMA la ruta (sin borrar las que tenía) y su
//    tarifa, una sola vez por archivo (marca en data/seed-flags.json), para no
//    pisar lo que alguien edite después desde la Base de Datos.
//  · Los costos van en "tarifas" (no en notas): las notas sí pueden llegarle a SOFIA
//    en una conversación con ese proveedor y el costo nunca debe salir hacia él.
const UNIDAD_DEFAULT = 'caja seca 53';
const FLAGS_FILE = path.join(__dirname, '../../data/seed-flags.json');
function leerFlags() { try { return JSON.parse(fs.readFileSync(FLAGS_FILE, 'utf8')); } catch { return {}; } }
function marcarFlag(k) { const f = leerFlags(); f[k] = new Date().toISOString(); try { fs.mkdirSync(path.dirname(FLAGS_FILE), { recursive: true }); fs.writeFileSync(FLAGS_FILE, JSON.stringify(f, null, 2)); } catch (e) { console.error('[Contactos] No se pudo guardar la marca', k, e.message); } }
const uneLista = (actual, nuevo) => { const a = String(actual || '').split(/[,;\n]+/).map(x => x.trim()).filter(Boolean); if (!a.some(x => x.toLowerCase() === nuevo.toLowerCase())) a.push(nuevo); return a.join(', '); };

async function cargarCatalogoRuta({ archivo, ruta, flag }) {
  let lista;
  try { lista = require('../data/' + archivo); } catch { return; }
  const yaFusionado = !!leerFlags()[flag];
  let nuevos = 0, fusionados = 0, fallos = 0;
  for (const p of lista) {
    try {
      const inactivo = ['Baja', 'Suspendido'].includes(p.estatus_catalogo);
      const linea = `${ruta}: $${Number(p.costo_promedio).toLocaleString('es-MX')} promedio · ${p.servicios} servicio(s) en la ruta`;
      let c = null;
      if (p.fusionar_con_telefono) c = await buscarPorTelefono(p.fusionar_con_telefono, 'sofia');
      if (!c && p.telefono && !p.fusionar_con_telefono) c = await buscarPorTelefono(p.telefono, 'sofia');
      if (!c && !p.telefono) c = (await listarPorAgente('SOFIA', { tipo: 'proveedor', q: p.empresa })).find(x => (x.empresa || '') === p.empresa) || null;
      if (!c) {
        c = await upsertContacto({
          agente: 'sofia', tipo: 'proveedor', nombre_completo: p.nombre, empresa: p.empresa, telefono: p.telefono || undefined,
          notas: `Clave: ${p.codigo} · Estatus en catálogo: ${p.estatus_catalogo}`,
          rutas: inactivo ? undefined : ruta, unidades: UNIDAD_DEFAULT,
          resumen_interaccion: `Alta desde el catálogo de proveedores (ruta ${ruta})`, canal: 'permanente',
        });
        await actualizarCampoProveedor(c.id, 'tarifas', linea);
        nuevos++;
      } else if (!yaFusionado) {
        if (!inactivo) await actualizarCampoProveedor(c.id, 'rutas', uneLista(c.rutas, ruta));
        if (!String(c.tarifas || '').includes(ruta)) await actualizarCampoProveedor(c.id, 'tarifas', [c.tarifas, linea].filter(Boolean).join(' | '));
        fusionados++;
      }
    } catch (e) { fallos++; console.error(`[Contactos] Error cargando proveedor ${p.codigo} (${archivo}):`, e.message); }
  }
  if (!fallos) marcarFlag(flag);
  if (nuevos || fusionados) console.log(`[Contactos] ${ruta}: ${nuevos} proveedores nuevos, ${fusionados} existentes actualizados`);
}

// Completa SOLO los campos que el contacto todavía no tiene (nunca pisa lo que ya hay)
async function rellenarSiVacio(id, campos) {
  const permitidos = ['empresa', 'notas', 'rutas', 'unidades']; // lista blanca: el nombre de columna nunca viene de fuera
  const entradas = Object.entries(campos || {}).filter(([k, v]) => permitidos.includes(k) && v);
  if (!entradas.length) return false;
  if (USA_DB) {
    try {
      await db.asegurarColumnasContactos();
      const sets = entradas.map(([k], i) => `${k} = COALESCE(NULLIF(${k}, ''), $${i + 1})`).join(', ');
      await db.query(`UPDATE contactos SET ${sets} WHERE id = $${entradas.length + 1}`, [...entradas.map(([, v]) => v), id]);
      return true;
    } catch (e) { console.error('[Contactos] Postgres falló al completar campos, cae a archivo:', e.message); }
  }
  const c = cache.find(x => x.id === id);
  if (!c) return false;
  for (const [k, v] of entradas) if (!c[k]) c[k] = v;
  guardarDisco();
  return true;
}

// ── Top 50 rutas más importantes (PDF, ene-sep 2026) ────────────────────────
// backend/data/proveedores-top50-rutas.json: 50 rutas, ya ordenadas de la que
// más se coloca a la que menos (rank 1→50 por servicios_totales), y dentro de
// cada ruta sus proveedores ya ordenados de más a menos colocaciones. Se
// procesan en ese mismo orden. Por proveedor se guarda: ruta(s) que maneja,
// teléfono, costo mínimo (en "tarifas", nunca en notas), contacto y cuántas
// veces colocó esa ruta — mismo criterio de "solo se completa lo que falte"
// que el resto de este archivo: nunca pisa lo que ya haya en la Base de Datos.
async function cargarTop50Rutas({ archivo = 'proveedores-top50-rutas.json', flag = 'top50-rutas-oct-2026' } = {}) {
  if (leerFlags()[flag]) return;
  let rutas;
  try { rutas = require('../data/' + archivo); } catch { return; }
  let nuevos = 0, actualizados = 0, fallos = 0;
  for (const ruta of rutas) {
    const rutaLabel = ruta.destino;
    for (const p of ruta.proveedores) {
      try {
        const tel = p.telefono && p.telefono !== 'Sin información' ? p.telefono : null;
        const nombre = p.contacto && p.contacto !== 'Sin información' ? p.contacto : p.empresa;
        const costoTxt = (p.costo_minimo === null || p.costo_minimo === undefined) ? 'sin dato' : `$${Number(p.costo_minimo).toLocaleString('es-MX')}`;
        const linea = `${rutaLabel}: ${costoTxt} mínimo · ${p.total} servicio(s) colocados (Top 50 Rutas ene-sep 2026)`;

        let c = null;
        if (tel) c = await buscarPorTelefono(tel, 'sofia');
        if (!c) c = (await listarPorAgente('SOFIA', { tipo: 'proveedor', q: p.empresa })).find(x => (x.empresa || '') === p.empresa) || null;

        if (!c) {
          c = await upsertContacto({
            agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, empresa: p.empresa, telefono: tel || undefined,
            notas: `Clave: ${p.codigo}`, rutas: rutaLabel, unidades: UNIDAD_DEFAULT,
            resumen_interaccion: `Alta desde Top 50 Rutas (${rutaLabel})`, canal: 'permanente',
          });
          await actualizarCampoProveedor(c.id, 'tarifas', linea);
          nuevos++;
        } else {
          await actualizarCampoProveedor(c.id, 'rutas', uneLista(c.rutas, rutaLabel));
          if (!String(c.tarifas || '').includes(rutaLabel)) await actualizarCampoProveedor(c.id, 'tarifas', [c.tarifas, linea].filter(Boolean).join(' | '));
          await rellenarSiVacio(c.id, { empresa: p.empresa, notas: `Clave: ${p.codigo}`, unidades: UNIDAD_DEFAULT });
          actualizados++;
        }
      } catch (e) { fallos++; console.error(`[Contactos] Error cargando ${p.codigo} en ruta ${rutaLabel}:`, e.message); }
    }
  }
  if (!fallos) marcarFlag(flag);
  console.log(`[Contactos] Top 50 Rutas: ${nuevos} proveedores nuevos, ${actualizados} existentes actualizados${fallos ? `, ${fallos} con error (se reintenta en el próximo arranque)` : ''}`);
}

// ── Rutas 51-100 (PDF, ene-sep 2026) ────────────────────────────────────────
// Mismo criterio que cargarTop50Rutas(), pero este reporte no trae "veces
// colocada" por proveedor (no hay columna de servicios/meses) — solo
// ranking, proveedor, contacto, teléfono y tarifa.
async function cargarRutas51a100({ archivo = 'proveedores-rutas-51-100.json', flag = 'rutas-51-100-oct-2026' } = {}) {
  if (leerFlags()[flag]) return;
  let rutas;
  try { rutas = require('../data/' + archivo); } catch { return; }
  let nuevos = 0, actualizados = 0, fallos = 0;
  for (const ruta of rutas) {
    const rutaLabel = ruta.destino;
    for (const p of ruta.proveedores) {
      try {
        const tel = p.telefono && p.telefono !== 'Sin información' ? p.telefono : null;
        const nombre = p.contacto && p.contacto !== 'Sin información' ? p.contacto : p.empresa;
        const costoTxt = (p.costo_minimo === null || p.costo_minimo === undefined) ? 'sin dato' : `$${Number(p.costo_minimo).toLocaleString('es-MX')}`;
        const linea = `${rutaLabel}: ${costoTxt} mínimo (Rutas 51-100 ene-sep 2026)`;

        let c = null;
        if (tel) c = await buscarPorTelefono(tel, 'sofia');
        if (!c) c = (await listarPorAgente('SOFIA', { tipo: 'proveedor', q: p.empresa })).find(x => (x.empresa || '') === p.empresa) || null;

        if (!c) {
          c = await upsertContacto({
            agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, empresa: p.empresa, telefono: tel || undefined,
            notas: `Clave: ${p.codigo}`, rutas: rutaLabel, unidades: UNIDAD_DEFAULT,
            resumen_interaccion: `Alta desde Rutas 51-100 (${rutaLabel})`, canal: 'permanente',
          });
          await actualizarCampoProveedor(c.id, 'tarifas', linea);
          nuevos++;
        } else {
          await actualizarCampoProveedor(c.id, 'rutas', uneLista(c.rutas, rutaLabel));
          if (!String(c.tarifas || '').includes(rutaLabel)) await actualizarCampoProveedor(c.id, 'tarifas', [c.tarifas, linea].filter(Boolean).join(' | '));
          await rellenarSiVacio(c.id, { empresa: p.empresa, notas: `Clave: ${p.codigo}`, unidades: UNIDAD_DEFAULT });
          actualizados++;
        }
      } catch (e) { fallos++; console.error(`[Contactos] Error cargando ${p.codigo} en ruta ${rutaLabel}:`, e.message); }
    }
  }
  if (!fallos) marcarFlag(flag);
  console.log(`[Contactos] Rutas 51-100: ${nuevos} proveedores nuevos, ${actualizados} existentes actualizados${fallos ? `, ${fallos} con error (se reintenta en el próximo arranque)` : ''}`);
}

// ── Cartera de clientes de SARA (AppSheet, 12-oct-2026) ─────────────────────
// backend/data/clientes-con-telefono-oct2026.json: los 55 clientes reales de
// SARA con sus 6 datos de ficha (razón social, RFC, estatus, contacto, correo,
// teléfono) — pedido explícito del usuario, mismos 6 campos que ya soporta
// bloqueDatosCliente(). Se identifica por teléfono (a diferencia de los
// clientes-destino del Top 50, que no traen uno). Se carga en orden
// Potencial → Intermitente → Recurrente a propósito: si dos filas comparten
// el mismo teléfono (pasa 3 veces en la fuente real — una persona de contacto
// que figura para más de una empresa), la última en cargarse gana el campo
// "empresa", y así la más importante (Recurrente) nunca queda pisada por una
// Potencial/Intermitente cargada después.
async function cargarClientesConTelefono({ archivo = 'clientes-con-telefono-oct2026.json', flag = 'clientes-telefono-oct-2026' } = {}) {
  if (leerFlags()[flag]) return;
  let clientes;
  try { clientes = require('../data/' + archivo); } catch { return; }
  let nuevos = 0, actualizados = 0, fallos = 0;
  for (const cl of clientes) {
    try {
      const existente = await buscarPorTelefono(cl.telefono, 'maria');
      await upsertContacto({
        agente: 'maria', tipo: 'cliente',
        nombre_completo: cl.nombre_completo || cl.empresa, telefono: cl.telefono, email: cl.email || null,
        empresa: cl.empresa, rfc: cl.rfc || null, estatus: cl.estatus || null, notas: cl.notas || null,
        resumen_interaccion: `Alta desde cartera de clientes AppSheet (${cl.estatus})`, canal: 'permanente',
      });
      if (existente) actualizados++; else nuevos++;
    } catch (e) { fallos++; console.error(`[Contactos] Error cargando cliente ${cl.empresa}:`, e.message); }
  }
  if (!fallos) marcarFlag(flag);
  console.log(`[Contactos] Cartera de clientes MARÍA: ${nuevos} clientes nuevos, ${actualizados} existentes actualizados${fallos ? `, ${fallos} con error (se reintenta en el próximo arranque)` : ''}`);
}

// ── Clientes (destino) del Top 50 de rutas ──────────────────────────────────
// backend/data/clientes-top50-rutas.json: la empresa/CEDIS que RECIBE la carga
// en cada una de las 50 rutas (columna "Cliente / Destino" del PDF, distinta
// del transportista que mueve la carga). No trae teléfono ni contacto — se
// identifica por nombre de empresa, no por teléfono como los proveedores.
async function cargarClientesTop50Rutas({ archivo = 'clientes-top50-rutas.json', flag = 'clientes-top50-rutas-oct-2026' } = {}) {
  if (leerFlags()[flag]) return;
  let clientes;
  try { clientes = require('../data/' + archivo); } catch { return; }
  let nuevos = 0, actualizados = 0, fallos = 0;
  for (const cl of clientes) {
    try {
      const notaUbicacion = `CEDIS/cliente destino en ${cl.ciudad}, ${cl.estado} (Top 50 Rutas ene-sep 2026)`;
      let c = (await listarPorAgente('SOFIA', { tipo: 'cliente', q: cl.empresa })).find(x => (x.empresa || '') === cl.empresa) || null;

      if (!c) {
        await upsertContacto({
          agente: 'sofia', tipo: 'cliente', nombre_completo: cl.empresa, empresa: cl.empresa,
          notas: notaUbicacion, rutas: cl.ruta,
          resumen_interaccion: `Alta desde Top 50 Rutas (${cl.ruta})`, canal: 'permanente',
        });
        nuevos++;
      } else {
        await actualizarCampoProveedor(c.id, 'rutas', uneLista(c.rutas, cl.ruta));
        await rellenarSiVacio(c.id, { notas: notaUbicacion });
        actualizados++;
      }
    } catch (e) { fallos++; console.error(`[Contactos] Error cargando cliente ${cl.empresa} (ruta ${cl.ruta}):`, e.message); }
  }
  if (!fallos) marcarFlag(flag);
  console.log(`[Contactos] Clientes Top 50 Rutas: ${nuevos} clientes nuevos, ${actualizados} existentes actualizados${fallos ? `, ${fallos} con error (se reintenta en el próximo arranque)` : ''}`);
}

// ── Directorio completo de proveedores (PDF de AppSheet, 27-sep-2026) ───────
// Clave, proveedor, contacto, teléfono, unidades (caja seca 53) y sus 3 rutas
// principales. Proveedor nuevo (por teléfono) → se crea completo. Proveedor que
// ya existía → SOLO se le completa lo que le falte (empresa, clave, unidades,
// rutas); nada de lo que ya tiene se sobreescribe. Sin rutas en el catálogo (nunca
// tuvieron servicios) = se guardan sin ruta y SOFIA no los contacta sola.
async function cargarDirectorio({ archivo, flag }) {
  if (leerFlags()[flag]) return;
  let lista;
  try { lista = require('../data/' + archivo); } catch { return; }
  let nuevos = 0, completados = 0, fallos = 0;
  for (const p of lista) {
    try {
      const notasNuevas = `Clave: ${p.codigo} · Estatus en catálogo: ${p.estatus_catalogo}` + (p.telefono_incompleto ? ` · Teléfono incompleto en catálogo: ${p.telefono_incompleto}` : '');
      let c = null;
      if (p.telefono) c = await buscarPorTelefono(p.telefono, 'sofia');
      else c = (await listarPorAgente('SOFIA', { tipo: 'proveedor', q: p.empresa })).find(x => (x.empresa || '') === p.empresa) || null;
      if (!c) {
        await upsertContacto({
          agente: 'sofia', tipo: 'proveedor', nombre_completo: p.nombre, empresa: p.empresa, telefono: p.telefono || undefined,
          notas: notasNuevas, rutas: p.rutas.length ? p.rutas.join(', ') : undefined, unidades: UNIDAD_DEFAULT,
          resumen_interaccion: 'Alta desde el directorio de proveedores con teléfono', canal: 'permanente',
        });
        nuevos++;
      } else {
        const ok = await rellenarSiVacio(c.id, { empresa: p.empresa, notas: notasNuevas, unidades: UNIDAD_DEFAULT, rutas: p.rutas.join(', ') });
        if (ok) completados++;
      }
    } catch (e) { fallos++; console.error(`[Contactos] Error cargando ${p.codigo} del directorio:`, e.message); }
  }
  if (!fallos) marcarFlag(flag);
  console.log(`[Contactos] Directorio: ${nuevos} proveedores nuevos, ${completados} existentes completados${fallos ? `, ${fallos} con error (se reintenta en el próximo arranque)` : ''}`);
}

// Unidad por defecto para todo proveedor de SOFIA que no tenga nada capturado (una sola vez)
async function unidadPorDefectoProveedores() {
  const flag = 'unidad-default-caja-seca-53';
  if (leerFlags()[flag]) return;
  try {
    const lista = await listarPorAgente('SOFIA', { tipo: 'proveedor' });
    let n = 0;
    for (const c of lista) if (!String(c.unidades || '').trim()) { await actualizarCampoProveedor(c.id, 'unidades', UNIDAD_DEFAULT); n++; }
    marcarFlag(flag);
    if (n) console.log(`[Contactos] Unidad "${UNIDAD_DEFAULT}" asignada a ${n} proveedores sin unidades`);
  } catch (e) { console.error('[Contactos] Error asignando unidad por defecto:', e.message); }
}

// ── Limpieza total de "rutas" — pedido explícito del usuario (06-oct-2026) ──
// Vacía el campo "rutas" de TODOS los proveedores y clientes (los del Top 50
// y también los de catálogos/directorio viejos), una sola vez. Después
// resetea las marcas del Top 50 para que cargarTop50Rutas()/
// cargarClientesTop50Rutas() lo vuelvan a sembrar completo y limpio, sin el
// corte a medias que había quedado antes ni el formato viejo de rutas.
// Las marcas de catálogo/directorio NO se resetean a propósito: esas rutas
// viejas (ej. "Monterrey-Guadalajara", flechas "→") quedan fuera para
// siempre, que es justo lo que se pidió.
async function limpiarTodasLasRutas() {
  const flag = 'limpieza-total-rutas-2026-10-06';
  if (leerFlags()[flag]) return;
  let limpiados = 0, fallos = 0;
  for (const tipo of ['proveedor', 'cliente']) {
    for (const agente of ['MARIA', 'SOFIA', 'NOA']) {
      let lista;
      try { lista = await listarPorAgente(agente, { tipo }); } catch (e) { console.error(`[Contactos] Error listando ${tipo}/${agente} para limpiar rutas:`, e.message); continue; }
      for (const c of lista) {
        if (!String(c.rutas || '').trim()) continue;
        try { await actualizarCampoProveedor(c.id, 'rutas', ''); limpiados++; }
        catch (e) { fallos++; console.error(`[Contactos] Error limpiando rutas de ${c.id}:`, e.message); }
      }
    }
  }
  if (!fallos) {
    marcarFlag(flag);
    const f = leerFlags();
    delete f['top50-rutas-oct-2026'];
    delete f['clientes-top50-rutas-oct-2026'];
    try { fs.writeFileSync(FLAGS_FILE, JSON.stringify(f, null, 2)); } catch (e) { console.error('[Contactos] No se pudieron resetear las marcas del Top 50:', e.message); }
  }
  console.log(`[Contactos] Limpieza total de rutas: ${limpiados} contactos vaciados${fallos ? `, ${fallos} con error (se reintenta en el próximo arranque)` : ''}`);
}

async function sembrarCatalogos() {
  await limpiarTodasLasRutas();
  await cargarCatalogoRuta({ archivo: 'proveedores-mty-gomez-palacio.json', ruta: 'Monterrey-Gómez Palacio', flag: 'catalogo-mty-gp-2026-09-27' });
  await cargarCatalogoRuta({ archivo: 'proveedores-mty-guadalajara.json', ruta: 'Monterrey-Guadalajara', flag: 'catalogo-mty-gdl-2026-09-27' });
  await cargarDirectorio({ archivo: 'proveedores-directorio.json', flag: 'directorio-proveedores-2026-09-27' });
  await cargarTop50Rutas();
  await cargarRutas51a100();
  await cargarClientesTop50Rutas();
  await cargarClientesConTelefono();
  await unidadPorDefectoProveedores();
}

async function sembrarContactosPermanentes() {
  for (const c of CONTACTOS_PERMANENTES) {
    try {
      const yaExiste = await buscarPorTelefono(c.telefono, c.agente);
      if (yaExiste) continue;
      await upsertContacto({
        agente: c.agente, tipo: c.tipo, nombre_completo: c.nombre_completo,
        telefono: c.telefono, notas: c.notas,
        resumen_interaccion: 'Alta permanente — protegido en código, no solo en disco/Postgres', canal: 'permanente',
      });
      console.log(`[Contactos] Sembrado contacto permanente: ${c.nombre_completo} (${c.telefono})`);
    } catch (e) {
      console.error(`[Contactos] Error sembrando contacto permanente ${c.nombre_completo}:`, e.message);
    }
  }
}
sembrarContactosPermanentes().then(sembrarRutasIniciales).then(sembrarCatalogos);

module.exports = { bloqueDirectorioProveedores, bloqueDirectorioNOA, protegerDatosProveedores, actualizarRutas, actualizarUnidades, actualizarPrioridad, actualizarExigenciaCalidad, actualizarSlaUrgencia, actualizarPlanner, porPlanner, subirManualCalidad, upsertContacto, eliminarContacto, listarPorAgente, obtenerDetalle, buscarPorTelefono, bloqueContactoConocido, obtenerPerfilClientePorNombre,
  // FASE 1 — memoria operativa estructurada del proveedor (ver sección arriba)
  obtenerPerfilOperativo, actualizarPerfilOperativo, fusionarPerfilOperativoCompleto, parsearPerfilOperativo, confianzaEfectiva, bloquePerfilOperativoProveedor,
  // Helpers de bajo nivel reusados por prospectosProveedor.js — mismo motor
  // de merge/confianza, nunca una copia paralela de esta lógica.
  perfilOperativoVacio, campoDato, actualizarCampoEscalarPerfil, upsertEntradaDireccional, normalizarTelefono,
  // FASE 3
  marcarSeguimientoRelacion, marcarSeguimientoRelacionSiCorresponde };
