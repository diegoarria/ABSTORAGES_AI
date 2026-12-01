// ── Prospectos de proveedor — números desconocidos que SÍ revelan info ──────
// Pedido explícito del usuario (FASE 1, 01-dic-2026, limitación #3 del
// entregable anterior): si un número que todavía NO está en la Base de Datos
// (contactos.js) le cuenta a SOFIA datos de su operación (flota, rutas,
// tarifas), antes esa información se perdía en silencio — actualizarPerfilOperativo
// regresaba null y ahí quedaba. Esto la conserva en un área de espera
// SEPARADA, nunca en la lista de proveedores autorizados: un prospecto
// JAMÁS se auto-promueve a proveedor — alguien del equipo lo revisa y lo
// vincula a mano (o lo descarta) desde Base de Datos.
//
// Reusa el MISMO motor de merge/confianza que contactos.js (perfilOperativoVacio,
// campoDato, actualizarCampoEscalarPerfil, upsertEntradaDireccional) — nunca
// una copia paralela de esa lógica.
//
// Persistencia: un solo archivo JSON (data/prospectos-proveedor.json),
// escritura atómica (.tmp + rename), igual que colocaciones.js — esto es
// intencionalmente más simple que contactos.js (sin Postgres): un prospecto
// es, por definición, información todavía no confiable ni autorizada, así
// que no necesita la misma durabilidad/alta disponibilidad que el directorio
// real de proveedores.
const fs = require('fs');
const path = require('path');
const contactos = require('./contactos');

const DATA_DIR = path.join(__dirname, '../../data');
const FILE = path.join(DATA_DIR, 'prospectos-proveedor.json');
const MAX_REGISTROS = 1000;

let db = { prospectos: [] };
try { if (fs.existsSync(FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) }; }
catch (e) { console.error('[ProspectosProveedor] No se pudo leer el archivo, se arranca vacío:', e.message); }

function guardar() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(db, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[ProspectosProveedor] Error guardando:', e.message); }
}

const ahora = () => new Date().toISOString();

// Candado por teléfono (mismo criterio que contactos.js) — dos mensajes casi
// simultáneos del mismo número desconocido no deben crear dos prospectos ni
// pisarse la mezcla.
const _cola = new Map();
function encolar(telefono, fn) {
  const key = contactos.normalizarTelefono(telefono) || String(telefono);
  const anterior = _cola.get(key) || Promise.resolve();
  const turno = anterior.catch(() => {}).then(fn);
  _cola.set(key, turno);
  return turno.finally(() => { if (_cola.get(key) === turno) _cola.delete(key); });
}

function buscarProspectoActivo(telefono) {
  const tel = contactos.normalizarTelefono(telefono);
  return db.prospectos.find(p => contactos.normalizarTelefono(p.telefono) === tel && !p.vinculado_a && !p.descartado) || null;
}

// Punto de entrada único que debe usar el resto del sistema (sofiaOperacion.js):
// intenta el camino normal (proveedor YA autorizado); si no existe, cae aquí
// en vez de perder el dato. Evita duplicados: si ya hay un prospecto activo
// para ese teléfono, lo actualiza en vez de crear uno nuevo; si el teléfono
// YA es un contacto autorizado (alguien lo dio de alta mientras tanto), no
// crea un prospecto — actualiza el contacto real directo.
async function registrarOActualizar(telefono, agente, nombre, cambios, meta = {}) {
  const directo = await contactos.actualizarPerfilOperativo(telefono, agente, cambios, meta);
  if (directo) return { tipo: 'contacto', perfil: directo };
  const prospecto = await encolar(telefono, () => _registrarProspectoInterno(telefono, nombre, cambios, meta));
  return { tipo: 'prospecto', prospecto };
}

function _registrarProspectoInterno(telefono, nombre, cambios, meta) {
  let p = buscarProspectoActivo(telefono);
  if (!p) {
    p = { id: 'PP-' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 5).toUpperCase(), telefono, nombre: nombre || null, perfil: contactos.perfilOperativoVacio(), creado: ahora(), actualizado: ahora(), vinculado_a: null, vinculado_en: null, descartado: false };
    db.prospectos.push(p);
    db.prospectos = db.prospectos.slice(-MAX_REGISTROS);
  }
  if (nombre && !p.nombre) p.nombre = nombre;
  for (const clave of ['flota_total', 'capacidad_semanal_potencial', 'capacidad_ofrecida', 'unidades_reservadas', 'unidades_confirmadas']) {
    if (cambios[clave] != null) contactos.actualizarCampoEscalarPerfil(p.perfil, clave, cambios[clave], meta);
  }
  if (Array.isArray(cambios.rutas)) for (const r of cambios.rutas) contactos.upsertEntradaDireccional(p.perfil.rutas, r, meta);
  if (Array.isArray(cambios.tarifas)) for (const t of cambios.tarifas) contactos.upsertEntradaDireccional(p.perfil.tarifas, t, meta);
  p.actualizado = ahora();
  guardar();
  return p;
}

const listarPendientes = () => db.prospectos.filter(p => !p.vinculado_a && !p.descartado).slice().sort((a, b) => new Date(b.actualizado) - new Date(a.actualizado));
const obtener = id => db.prospectos.find(p => p.id === id) || null;

function descartar(id, motivo) {
  const p = obtener(id);
  if (!p) return null;
  p.descartado = true; p.descartado_motivo = motivo || null; p.descartado_en = ahora();
  guardar();
  return p;
}

// Vincula un prospecto a un proveedor YA autorizado en contactos.js — fusiona
// el perfil acumulado del prospecto (con la confianza/historial que ya
// traía cada dato, no se reinventa) dentro del perfil del contacto real.
// Nunca crea un contacto nuevo: si el proveedor destino no existe, falla.
async function vincular(prospectoId, telefonoContactoDestino, agente = 'sofia') {
  const p = obtener(prospectoId);
  if (!p) return { ok: false, motivo: 'prospecto_no_encontrado' };
  if (p.vinculado_a) return { ok: false, motivo: 'ya_vinculado' };
  const perfilFusionado = await contactos.fusionarPerfilOperativoCompleto(telefonoContactoDestino, agente, p.perfil);
  if (!perfilFusionado) return { ok: false, motivo: 'contacto_destino_no_encontrado' };
  const destino = await contactos.buscarPorTelefono(telefonoContactoDestino, agente);
  p.vinculado_a = destino.id;
  p.vinculado_en = ahora();
  guardar();
  return { ok: true, contactoId: destino.id, perfil: perfilFusionado };
}

module.exports = { registrarOActualizar, listarPendientes, obtener, descartar, vincular, buscarProspectoActivo };
