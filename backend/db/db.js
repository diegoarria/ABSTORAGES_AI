require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

// Sin DATABASE_URL, este módulo queda inerte — cada función revisa `pool`
// antes de consultar, así requerirlo nunca truena si Postgres no está configurado.
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: /localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
}) : null;

if (pool) {
  pool.on('error', (err) => {
    console.error('[DB] Error inesperado en cliente inactivo:', err);
  });
}

function requerirPool() {
  if (!pool) throw new Error('DATABASE_URL no configurada');
  return pool;
}

const query = (text, params) => requerirPool().query(text, params);

const getClient = () => requerirPool().connect();

// ─── COMPROMISOS DE CAPACIDAD (FASE 3 — lock transaccional) ─────────────────
// Pedido explícito del usuario (01-dic-2026): evitar que la misma capacidad
// de un proveedor se comprometa dos veces desde folios distintos al mismo
// tiempo. `capacidad_ofrecida` sigue viviendo SOLO en contactos.js (Fase 1) —
// esta tabla únicamente cuenta consumo contra ese número, nunca lo duplica.
// Mismo patrón de auto-migración perezosa que asegurarColumnasContactos.
let tablaCompromisos = null;
function asegurarTablaCompromisos() {
  if (!tablaCompromisos) {
    tablaCompromisos = query(`
      CREATE TABLE IF NOT EXISTS compromisos_capacidad (
        id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        folio VARCHAR(40) NOT NULL,
        proveedor_telefono VARCHAR(20) NOT NULL,
        semana VARCHAR(10) NOT NULL, -- 'YYYY-Www' (ISO), hora Monterrey
        fecha VARCHAR(10),
        origen TEXT, destino TEXT, tipo_unidad TEXT,
        unidades INTEGER NOT NULL DEFAULT 1,
        estado VARCHAR(20) NOT NULL DEFAULT 'reservado', -- reservado | confirmado | liberado | vencido | cancelado
        motivo TEXT,
        creado_en TIMESTAMPTZ DEFAULT NOW(),
        actualizado_en TIMESTAMPTZ DEFAULT NOW(),
        expira_en TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_compromisos_proveedor_semana ON compromisos_capacidad (proveedor_telefono, semana);
      CREATE INDEX IF NOT EXISTS idx_compromisos_folio ON compromisos_capacidad (folio);
    `).catch(e => { tablaCompromisos = null; throw e; });
  }
  return tablaCompromisos;
}

// Reserva (o confirma directo) capacidad de un proveedor para una semana,
// dentro de una transacción con advisory lock — dos llamadas concurrentes
// para el MISMO proveedor+semana quedan serializadas por Postgres, nunca se
// pisan. `pg_advisory_xact_lock` se libera solo al hacer COMMIT/ROLLBACK, y
// también si la conexión muere a medias (garantía nativa de Postgres, cubre
// "protección frente a errores y procesos interrumpidos" sin código extra).
async function reservarCompromisoCapacidad({ folio, proveedorTelefono, semana, fecha, origen, destino, tipoUnidad, unidades = 1, capacidadMaxima, estadoInicial = 'reservado', ttlMinutos = 60 }) {
  await asegurarTablaCompromisos();
  const client = await getClient();
  try {
    await client.query('BEGIN');
    // Advisory lock determinístico por (proveedor, semana) — hashtext() da un
    // entero estable para la misma cadena, así dos transacciones con el mismo
    // proveedor+semana siempre compiten por la MISMA llave, sin importar el
    // orden en que lleguen.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${proveedorTelefono}|${semana}`]);

    // CORRECCIÓN (01-dic-2026, auditoría de cierre): dedup por (folio,
    // proveedor) — si el proveedor re-confirma su oferta varias veces para
    // el MISMO folio (mensajes repetidos en el chat), antes esto creaba una
    // fila nueva cada vez, inflando su propio consumo de capacidad y podía
    // disparar "capacidad_agotada" en falso contra sí mismo. Ahora, si ya
    // hay un compromiso activo para ese folio+proveedor exacto, se regresa
    // ese mismo en vez de duplicar.
    const existente = await client.query(
      `SELECT * FROM compromisos_capacidad WHERE folio = $1 AND proveedor_telefono = $2 AND estado IN ('reservado', 'confirmado') LIMIT 1`,
      [folio, proveedorTelefono]
    );
    if (existente.rows[0]) {
      await client.query('COMMIT');
      return { ok: true, compromiso: existente.rows[0], restante: null, yaExistia: true };
    }

    let restante = null;
    if (capacidadMaxima != null) {
      const { rows } = await client.query(
        `SELECT COALESCE(SUM(unidades), 0) AS comprometidas FROM compromisos_capacidad
         WHERE proveedor_telefono = $1 AND semana = $2 AND estado IN ('reservado', 'confirmado')`,
        [proveedorTelefono, semana]
      );
      const comprometidas = Number(rows[0].comprometidas);
      restante = capacidadMaxima - comprometidas;
      if (unidades > restante) {
        await client.query('ROLLBACK');
        return { ok: false, motivo: 'capacidad_agotada', comprometidas, capacidadMaxima, restante };
      }
    }

    const expiraEn = estadoInicial === 'reservado' ? new Date(Date.now() + ttlMinutos * 60000).toISOString() : null;
    const { rows } = await client.query(
      `INSERT INTO compromisos_capacidad (folio, proveedor_telefono, semana, fecha, origen, destino, tipo_unidad, unidades, estado, expira_en)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [folio, proveedorTelefono, semana, fecha || null, origen || null, destino || null, tipoUnidad || null, unidades, estadoInicial, expiraEn]
    );
    await client.query('COMMIT');
    return { ok: true, compromiso: rows[0], restante: restante == null ? null : restante - unidades };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

async function confirmarCompromisoCapacidad(folio, proveedorTelefono) {
  await asegurarTablaCompromisos();
  const { rows } = await query(
    `UPDATE compromisos_capacidad SET estado = 'confirmado', actualizado_en = NOW(), expira_en = NULL
     WHERE folio = $1 AND proveedor_telefono = $2 AND estado = 'reservado' RETURNING *`,
    [folio, proveedorTelefono]
  );
  return rows;
}

async function liberarCompromisoCapacidad({ id, folio, proveedorTelefono, proveedorExcluir, motivo, estadoNuevo = 'liberado', soloEstados = ['reservado', 'confirmado'] }) {
  await asegurarTablaCompromisos();
  const cond = [], vals = [];
  if (id) { vals.push(id); cond.push(`id = $${vals.length}`); }
  if (folio) { vals.push(folio); cond.push(`folio = $${vals.length}`); }
  if (proveedorTelefono) { vals.push(proveedorTelefono); cond.push(`proveedor_telefono = $${vals.length}`); }
  if (proveedorExcluir) { vals.push(proveedorExcluir); cond.push(`proveedor_telefono != $${vals.length}`); }
  if (!cond.length) return [];
  vals.push(soloEstados);
  cond.push(`estado = ANY($${vals.length}::text[])`);
  vals.push(motivo || null);
  const { rows } = await query(
    `UPDATE compromisos_capacidad SET estado = $${vals.length + 1}, motivo = COALESCE($${vals.length}, motivo), actualizado_en = NOW(), expira_en = NULL
     WHERE ${cond.join(' AND ')} RETURNING *`,
    [...vals, estadoNuevo]
  );
  return rows;
}

// Vence (libera) reservas provisionales cuyo plazo ya pasó — nunca toca
// 'confirmado' (esas solo se liberan explícitamente). Se corre periódico,
// ver capacityCommitmentManager.js.
async function expirarCompromisosVencidos() {
  await asegurarTablaCompromisos();
  const { rows } = await query(
    `UPDATE compromisos_capacidad SET estado = 'vencido', actualizado_en = NOW()
     WHERE estado = 'reservado' AND expira_en < NOW() RETURNING *`
  );
  return rows;
}

async function compromisosActivos(proveedorTelefono, semana) {
  await asegurarTablaCompromisos();
  const { rows } = await query(
    `SELECT * FROM compromisos_capacidad WHERE proveedor_telefono = $1 AND semana = $2 AND estado IN ('reservado', 'confirmado') ORDER BY creado_en`,
    [proveedorTelefono, semana]
  );
  return rows;
}

// ─── FOLIOS ──────────────────────────────────────────────────────────────────

async function crearFolio(data) {
  const folio = await generarFolio();
  const { rows } = await query(
    `INSERT INTO folios (folio, cliente_id, origen, destino, cp_origen, cp_destino, tipo_unidad, mercancia, peso, fecha_carga, hora_cita, precio_cliente, condiciones_especiales)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [folio, data.cliente_id, data.origen, data.destino, data.cp_origen, data.cp_destino,
     data.tipo_unidad, data.mercancia, data.peso, data.fecha_carga, data.hora_cita,
     data.precio_cliente, data.condiciones_especiales]
  );
  return rows[0];
}

async function generarFolio() {
  const { rows } = await query('SELECT COUNT(*) FROM folios');
  const num = String(parseInt(rows[0].count) + 1).padStart(4, '0');
  const yy = String(new Date().getFullYear()).slice(-2);
  return `OP-ABS-${yy}-${num}`;
}

async function actualizarEstatusFolio(folioId, nuevoEstatus) {
  const { rows } = await query(
    `UPDATE folios SET estatus = $1, estatus_anterior = estatus WHERE id = $2 RETURNING *`,
    [nuevoEstatus, folioId]
  );
  return rows[0];
}

async function obtenerFoliosPorEstatus(estatus) {
  const { rows } = await query(
    `SELECT f.*, c.nombre_comercial as cliente_nombre, p.razon_social as proveedor_nombre
     FROM folios f
     LEFT JOIN clientes c ON f.cliente_id = c.id
     LEFT JOIN proveedores p ON f.proveedor_id = p.id
     WHERE f.estatus = $1
     ORDER BY f.created_at DESC`,
    [estatus]
  );
  return rows;
}

async function obtenerFolioActivo() {
  const { rows } = await query(
    `SELECT f.*, c.nombre_comercial as cliente_nombre, p.razon_social as proveedor_nombre
     FROM folios f
     LEFT JOIN clientes c ON f.cliente_id = c.id
     LEFT JOIN proveedores p ON f.proveedor_id = p.id
     WHERE f.estatus NOT IN ('CONCLUIDO')
     ORDER BY f.created_at DESC`
  );
  return rows;
}

async function obtenerFolioPorFolio(folio) {
  const { rows } = await query(
    `SELECT f.*, c.nombre_comercial as cliente_nombre, c.razon_social as cliente_razon_social,
            p.razon_social as proveedor_nombre
     FROM folios f
     LEFT JOIN clientes c ON f.cliente_id = c.id
     LEFT JOIN proveedores p ON f.proveedor_id = p.id
     WHERE f.folio = $1`,
    [folio]
  );
  return rows[0] || null;
}

// Inserta el folio si no existe, o actualiza los campos si SARA/SOFIA lo
// vuelven a reportar (el folio lo genera SARA en el prompt, no esta función).
async function upsertFolio(datos) {
  const { rows } = await query(
    `INSERT INTO folios (folio, cliente_id, origen, destino, tipo_unidad, mercancia, peso, fecha_carga, precio_cliente, condiciones_especiales)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (folio) DO UPDATE SET
       cliente_id            = COALESCE(EXCLUDED.cliente_id, folios.cliente_id),
       origen                = COALESCE(EXCLUDED.origen, folios.origen),
       destino               = COALESCE(EXCLUDED.destino, folios.destino),
       tipo_unidad           = COALESCE(EXCLUDED.tipo_unidad, folios.tipo_unidad),
       mercancia             = COALESCE(EXCLUDED.mercancia, folios.mercancia),
       peso                  = COALESCE(EXCLUDED.peso, folios.peso),
       fecha_carga           = COALESCE(EXCLUDED.fecha_carga, folios.fecha_carga),
       precio_cliente        = COALESCE(EXCLUDED.precio_cliente, folios.precio_cliente),
       condiciones_especiales = COALESCE(EXCLUDED.condiciones_especiales, folios.condiciones_especiales)
     RETURNING *`,
    [datos.folio, datos.cliente_id, datos.origen, datos.destino, datos.tipo_unidad,
     datos.mercancia, datos.peso, datos.fecha_carga, datos.precio_cliente, datos.condiciones_especiales]
  );
  return rows[0];
}

// ─── CLIENTES ────────────────────────────────────────────────────────────────

// Encuentra un cliente por RFC (si viene) o por razon_social+teléfono; si no
// existe, lo crea. Devuelve el registro completo (incluye id).
async function buscarOCrearCliente({ razon_social, rfc, telefono, email }) {
  if (rfc) {
    const { rows } = await query('SELECT * FROM clientes WHERE rfc = $1 LIMIT 1', [rfc]);
    if (rows[0]) return rows[0];
  }
  if (razon_social && telefono) {
    const { rows } = await query(
      'SELECT * FROM clientes WHERE razon_social = $1 AND contacto_comercial_tel = $2 LIMIT 1',
      [razon_social, telefono]
    );
    if (rows[0]) return rows[0];
  }
  const { rows } = await query(
    `INSERT INTO clientes (razon_social, rfc, contacto_comercial_tel, contacto_comercial_email, estatus)
     VALUES ($1,$2,$3,$4,'ACTIVO') RETURNING *`,
    [razon_social || 'Sin nombre', rfc || null, telefono || null, email || null]
  );
  return rows[0];
}

// ─── CONTACTOS (memoria compartida MARÍA/SOFIA/NOA) ──────────────────────────

// Busca por teléfono (o email si no hay teléfono); si existe, actualiza campos
// no vacíos + fecha_ultimo_contacto y agrega una interacción. Si no existe,
// crea el contacto (agente_asignado = agente, nunca se sobreescribe después)
// más su primera interacción.
// El schema.sql solo se aplica a mano (POST /api/admin/db-migrate), así que
// una columna nueva NO existe en producción hasta que alguien lo corra — y
// cada UPDATE/INSERT que la mencione fallaba. Aquí las columnas de proveedor
// se aseguran solas, una vez por arranque, antes de usarlas.
let columnasContactos = null;
function asegurarColumnasContactos() {
  if (!columnasContactos) {
    // perfil_operativo (FASE 1 — SOFIA AI Phase 1, 01-dic-2026): memoria
    // estructurada de proveedor (flota/capacidad/rutas direccionales/tarifas
    // históricas, cada dato con metadatos de confianza) — ver
    // backend/services/contactos.js. Un solo TEXT con JSON serializado,
    // mismo criterio que ya usa "tarifas" aquí mismo — nunca una tabla nueva
    // para esto, para no romper el patrón de auto-migración perezosa.
    columnasContactos = query('ALTER TABLE contactos ADD COLUMN IF NOT EXISTS rutas TEXT, ADD COLUMN IF NOT EXISTS unidades TEXT, ADD COLUMN IF NOT EXISTS tarifas TEXT, ADD COLUMN IF NOT EXISTS rfc TEXT, ADD COLUMN IF NOT EXISTS estatus TEXT, ADD COLUMN IF NOT EXISTS prioridad TEXT, ADD COLUMN IF NOT EXISTS exigencia_calidad TEXT, ADD COLUMN IF NOT EXISTS sla_urgencia TEXT, ADD COLUMN IF NOT EXISTS perfil_relacion TEXT, ADD COLUMN IF NOT EXISTS perfil_actualizado TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS planner_asignado TEXT, ADD COLUMN IF NOT EXISTS perfil_operativo TEXT, ADD COLUMN IF NOT EXISTS ultimo_seguimiento_relacion_en TIMESTAMPTZ')
      .catch(e => { columnasContactos = null; throw e; });
  }
  return columnasContactos;
}

// FASE 1 — memoria operativa estructurada del proveedor (ver
// backend/services/contactos.js, que arma y mezcla el JSON; aquí solo se
// persiste/lee, igual que actualizarPerfilRelacion de al lado).
async function actualizarPerfilOperativo(id, perfilJson) {
  await asegurarColumnasContactos();
  const { rows } = await query('UPDATE contactos SET perfil_operativo = $1 WHERE id = $2 RETURNING *', [JSON.stringify(perfilJson), id]);
  return rows[0] || null;
}

async function upsertContacto({ agente, tipo, nombre_completo, telefono, email, empresa, tipo_carga, notas, rutas, unidades, resumen_interaccion, canal, rfc, estatus, prioridad, exigencia_calidad, sla_urgencia }) {
  await asegurarColumnasContactos();
  let existente = null;
  if (telefono) {
    const { rows } = await query('SELECT * FROM contactos WHERE telefono = $1 LIMIT 1', [telefono]);
    existente = rows[0] || null;
  }
  if (!existente && email) {
    const { rows } = await query('SELECT * FROM contactos WHERE email = $1 LIMIT 1', [email]);
    existente = rows[0] || null;
  }

  let contacto;
  if (existente) {
    const { rows } = await query(
      `UPDATE contactos SET
         nombre_completo = COALESCE(NULLIF($1,''), nombre_completo),
         telefono        = COALESCE(NULLIF($2,''), telefono),
         email           = COALESCE(NULLIF($3,''), email),
         empresa         = COALESCE(NULLIF($4,''), empresa),
         tipo_carga      = COALESCE(NULLIF($5,''), tipo_carga),
         notas           = COALESCE(NULLIF($6,''), notas),
         rutas           = COALESCE(NULLIF($8,''), rutas),
         unidades        = COALESCE(NULLIF($9,''), unidades),
         rfc             = COALESCE(NULLIF($10,''), rfc),
         estatus         = COALESCE(NULLIF($11,''), estatus, CASE WHEN tipo = 'cliente' THEN 'Activo' ELSE NULL END),
         prioridad          = COALESCE(NULLIF($12,''), prioridad),
         exigencia_calidad  = COALESCE(NULLIF($13,''), exigencia_calidad),
         sla_urgencia       = COALESCE(NULLIF($14,''), sla_urgencia),
         fecha_ultimo_contacto = NOW()
       WHERE id = $7 RETURNING *`,
      [nombre_completo || '', telefono || '', email || '', empresa || '', tipo_carga || '', notas || '', existente.id, rutas || '', unidades || '', rfc || '', estatus || '', prioridad || '', exigencia_calidad || '', sla_urgencia || '']
    );
    contacto = rows[0];
  } else {
    const { rows } = await query(
      `INSERT INTO contactos (agente_asignado, tipo, nombre_completo, telefono, email, empresa, tipo_carga, notas, rutas, unidades, rfc, estatus, prioridad, exigencia_calidad, sla_urgencia)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [agente.toUpperCase(), tipo, nombre_completo || 'Sin nombre', telefono || null, email || null, empresa || null, tipo_carga || null, notas || null, rutas || null, unidades || null, rfc || null, estatus || (tipo === 'cliente' ? 'Activo' : null), prioridad || null, exigencia_calidad || null, sla_urgencia || null]
    );
    contacto = rows[0];
  }

  await query(
    `INSERT INTO interacciones (contacto_id, agente, canal, resumen)
     VALUES ($1,$2,$3,$4)`,
    [contacto.id, agente.toUpperCase(), canal || 'otro', resumen_interaccion || null]
  );

  return contacto;
}

async function listarContactosPorAgente(agente, { tipo, q } = {}) {
  const AGENTE = agente.toUpperCase();
  // NOA no da de alta contactos propios — vigila viajes que arman SARA y
  // SOFIA, así que ve la base completa sin filtrar por agente_asignado
  // (mismo criterio que la versión de archivo en contactos.js).
  // SARA → MARÍA (oct-2026): filas viejas traen 'SARA', las nuevas 'MARIA' —
  // mismo agente, se buscan ambas (ver aliasAgente en services/contactos.js).
  const aliases = (AGENTE === 'MARIA' || AGENTE === 'SARA') ? ['MARIA', 'SARA'] : [AGENTE];
  const cond = AGENTE === 'NOA' ? ['1=1'] : [`(agente_asignado = ANY($1::text[]) OR id IN (SELECT contacto_id FROM interacciones WHERE agente = ANY($1::text[])))`];
  const vals = AGENTE === 'NOA' ? [] : [aliases];
  if (tipo) { vals.push(tipo); cond.push(`tipo = $${vals.length}`); }
  if (q) {
    vals.push(`%${q}%`);
    cond.push(`(nombre_completo ILIKE $${vals.length} OR empresa ILIKE $${vals.length} OR tipo_carga ILIKE $${vals.length})`);
  }
  const { rows } = await query(
    `SELECT * FROM contactos WHERE ${cond.join(' AND ')} ORDER BY fecha_ultimo_contacto DESC`,
    vals
  );
  return rows;
}

async function obtenerContactoDetalle(id) {
  const { rows: contactoRows } = await query('SELECT * FROM contactos WHERE id = $1', [id]);
  if (!contactoRows[0]) return null;
  const { rows: interacciones } = await query(
    'SELECT * FROM interacciones WHERE contacto_id = $1 ORDER BY fecha DESC',
    [id]
  );
  return { ...contactoRows[0], interacciones };
}

async function buscarContactoPorTelefono(telefono, agente) {
  const { rows } = await query('SELECT * FROM contactos WHERE telefono LIKE $1 LIMIT 1', [`%${telefono}`]);
  if (!rows[0]) return null;
  const { rows: interacciones } = await query(
    'SELECT * FROM interacciones WHERE contacto_id = $1 ORDER BY fecha DESC LIMIT 10',
    [rows[0].id]
  );
  return { ...rows[0], interacciones };
}

// FASE 3 — marca cuándo fue el último seguimiento "de relación" (no
// transaccional de un folio) que se le mandó a este proveedor, para no
// mandarle otro antes de SOFIA_SEGUIMIENTO_RELACION_MIN_DIAS (ver
// supplierFollowUp.js).
async function marcarSeguimientoRelacion(id) {
  await asegurarColumnasContactos();
  const { rows } = await query('UPDATE contactos SET ultimo_seguimiento_relacion_en = NOW() WHERE id = $1 RETURNING *', [id]);
  return rows[0] || null;
}

// CORRECCIÓN (01-dic-2026, auditoría de cierre): versión atómica para evitar
// seguimientos duplicados bajo EJECUCIONES SIMULTÁNEAS (dos tick() corriendo
// a la vez, o un disparo manual que coincide con el automático). El
// UPDATE...WHERE es una sola sentencia — Postgres la ejecuta de forma
// atómica, así que de dos llamadas concurrentes para el MISMO contacto solo
// UNA actualiza la fila (la otra ve 0 filas afectadas porque la condición ya
// dejó de cumplirse) y sabe que "perdió" la carrera, sin lock explícito.
async function marcarSeguimientoRelacionSiCorresponde(id, minDiasFrecuencia) {
  await asegurarColumnasContactos();
  const { rows } = await query(
    `UPDATE contactos SET ultimo_seguimiento_relacion_en = NOW()
     WHERE id = $1 AND (ultimo_seguimiento_relacion_en IS NULL OR ultimo_seguimiento_relacion_en < NOW() - ($2 || ' days')::interval)
     RETURNING *`,
    [id, minDiasFrecuencia]
  );
  return rows[0] || null; // null = alguien más ya lo marcó justo antes (perdió la carrera)
}

async function actualizarPerfilRelacion(id, texto) {
  await asegurarColumnasContactos();
  const { rows } = await query('UPDATE contactos SET perfil_relacion = $1, perfil_actualizado = NOW() WHERE id = $2 RETURNING *', [texto, id]);
  return rows[0] || null;
}

async function eliminarContacto(id) {
  await query('DELETE FROM interacciones WHERE contacto_id = $1', [id]);
  const { rows } = await query('DELETE FROM contactos WHERE id = $1 RETURNING id', [id]);
  return rows.length > 0;
}

// ─── PROVEEDORES ─────────────────────────────────────────────────────────────

async function obtenerProveedoresPorRuta(origen, destino) {
  const { rows } = await query(
    `SELECT * FROM proveedores
     WHERE $1 = ANY(rutas_operadas) OR $2 = ANY(rutas_operadas)
     AND estatus = 'ACTIVO'
     ORDER BY clasificacion ASC, viajes_completados DESC`,
    [origen, destino]
  );
  return rows;
}

async function obtenerProveedoresRecurrentes() {
  const { rows } = await query(
    `SELECT * FROM proveedores WHERE clasificacion = 'RECURRENTE' AND estatus = 'ACTIVO'`
  );
  return rows;
}

async function actualizarClasificacionProveedor(proveedorId) {
  const { rows } = await query('SELECT viajes_completados FROM proveedores WHERE id = $1', [proveedorId]);
  if (!rows[0]) return;
  const viajes = rows[0].viajes_completados;
  let clasificacion = 'POTENCIAL';
  if (viajes >= 3) clasificacion = 'RECURRENTE';
  else if (viajes >= 1) clasificacion = 'INTERMITENTE';
  await query('UPDATE proveedores SET clasificacion = $1 WHERE id = $2', [clasificacion, proveedorId]);
}

// ─── TARIFARIO ───────────────────────────────────────────────────────────────

async function consultarTarifa(origen, destino, tipoUnidad) {
  const { rows } = await query(
    `SELECT * FROM tarifario
     WHERE LOWER(origen) LIKE LOWER($1) AND LOWER(destino) LIKE LOWER($2)
     AND tipo_unidad = $3 AND vigente = TRUE
     ORDER BY created_at DESC LIMIT 1`,
    [`%${origen}%`, `%${destino}%`, tipoUnidad]
  );
  return rows[0] || null;
}

// ─── ACTIVIDAD LOG ────────────────────────────────────────────────────────────

async function registrarActividad(agente, tipo, folio, mensaje, metadata = {}) {
  const { rows } = await query(
    `INSERT INTO actividad_log (agente, tipo, folio, mensaje, metadata)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [agente, tipo, folio, mensaje, JSON.stringify(metadata)]
  );
  return rows[0];
}

async function obtenerActividadReciente(limite = 50) {
  const { rows } = await query(
    `SELECT * FROM actividad_log ORDER BY created_at DESC LIMIT $1`,
    [limite]
  );
  return rows;
}

// ─── CONVERSACIONES ──────────────────────────────────────────────────────────

async function guardarMensaje(agente, sessionId, role, content, metadata = {}) {
  await query(
    `INSERT INTO conversaciones (agente, session_id, role, content, metadata)
     VALUES ($1,$2,$3,$4,$5)`,
    [agente, sessionId, role, content, JSON.stringify(metadata)]
  );
}

async function obtenerHistorialConversacion(agente, sessionId, limite = 20) {
  const { rows } = await query(
    `SELECT role, content FROM conversaciones
     WHERE agente = $1 AND session_id = $2
     ORDER BY created_at ASC LIMIT $3`,
    [agente, sessionId, limite]
  );
  return rows;
}

// ─── ALERTAS ─────────────────────────────────────────────────────────────────

async function crearAlerta(folioId, tipo, descripcion, nivel = 'ALTA') {
  const { rows } = await query(
    `INSERT INTO alertas (folio_id, tipo, descripcion, nivel)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [folioId, tipo, descripcion, nivel]
  );
  return rows[0];
}

// ─── METRICAS ─────────────────────────────────────────────────────────────────

async function obtenerMetricas() {
  const [foliosActivos, foliosHoy, proveedoresActivos, alertasActivas] = await Promise.all([
    query(`SELECT COUNT(*) FROM folios WHERE estatus NOT IN ('CONCLUIDO')`),
    query(`SELECT COUNT(*) FROM folios WHERE DATE(created_at) = CURRENT_DATE`),
    query(`SELECT COUNT(*) FROM proveedores WHERE estatus = 'ACTIVO'`),
    query(`SELECT COUNT(*) FROM alertas WHERE resuelta = FALSE`),
  ]);
  return {
    folios_activos: parseInt(foliosActivos.rows[0].count),
    folios_hoy: parseInt(foliosHoy.rows[0].count),
    proveedores_activos: parseInt(proveedoresActivos.rows[0].count),
    alertas_activas: parseInt(alertasActivas.rows[0].count),
  };
}

// ─── SETUP ────────────────────────────────────────────────────────────────────

// Aplica schema.sql contra la base ya conectada — idempotente, seguro de repetir.
async function aplicarSchema() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await requerirPool().query(sql);
  return { ok: true };
}

module.exports = {
  asegurarColumnasContactos,
  pool,
  query,
  getClient,
  aplicarSchema,
  crearFolio,
  generarFolio,
  actualizarEstatusFolio,
  obtenerFoliosPorEstatus,
  obtenerFolioActivo,
  obtenerFolioPorFolio,
  upsertFolio,
  buscarOCrearCliente,
  upsertContacto,
  listarContactosPorAgente,
  obtenerContactoDetalle,
  buscarContactoPorTelefono,
  actualizarPerfilRelacion,
  actualizarPerfilOperativo,
  eliminarContacto,
  obtenerProveedoresPorRuta,
  obtenerProveedoresRecurrentes,
  actualizarClasificacionProveedor,
  consultarTarifa,
  registrarActividad,
  obtenerActividadReciente,
  guardarMensaje,
  obtenerHistorialConversacion,
  crearAlerta,
  obtenerMetricas,
  // FASE 3 — compromisos de capacidad (lock transaccional)
  asegurarTablaCompromisos, reservarCompromisoCapacidad, confirmarCompromisoCapacidad,
  liberarCompromisoCapacidad, expirarCompromisosVencidos, compromisosActivos,
  marcarSeguimientoRelacion, marcarSeguimientoRelacionSiCorresponde,
};
