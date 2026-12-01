// ── FASE 4 — Intelligent Capacity Allocation (prioridad 2) ───────────────────
// Pedido explícito del usuario (01-dic-2026): cuando llega una solicitud de
// VARIAS unidades, proponer cómo repartirla entre distintos proveedores —
// nunca reservar nada por su cuenta. La reserva/confirmación real sigue
// pasando por capacityCommitmentManager.js (locks transaccionales, Fase 3),
// una llamada por proveedor, bajo el MISMO folio — esa tabla ya soporta
// varios proveedores por folio de forma nativa, así que esto NO toca el
// modelo "1 folio = 1 ganador" de colocaciones.js (ese sigue intacto para
// el caso de siempre, un camión por folio).
//
// Reutiliza supplierScore.generarRanking (Fase 2, explicable y determinista)
// para decidir el ORDEN de prioridad — esto solo decide CUÁNTAS unidades le
// toca a cada quien del ranking ya calculado, nunca recalcula el ranking.
const fs = require('fs');
const path = require('path');
const supplierScore = require('./supplierScore');
const capacityCommitmentManager = require('./capacityCommitmentManager');
const actividadBus = require('./actividadBus');

const feed = e => actividadBus.emitir({ agente: 'SOFIA', ...e });

// ── Propuestas pendientes de confirmar ───────────────────────────────────
// Fase 4.5 (01-dic-2026): "primero generar propuestas, nunca confirmar ni
// reservar automáticamente" — se guarda la ÚLTIMA propuesta por folio para
// que el paso de confirmación (humano, vía el flujo de aprobación existente)
// no tenga que volver a mandar el reparto completo, solo el folio.
//
// CORRECCIÓN (01-dic-2026, auditoría final de seguridad operativa): antes
// vivía solo en un Map en memoria — un reinicio del proceso con una
// propuesta generada pero aún sin confirmar la perdía por completo (la
// CONFIRMACIÓN sí está en Postgres vía capacityCommitmentManager, pero la
// propuesta misma no). Ahora se persiste a disco (mismo patrón atómico
// .tmp+rename que colocaciones.js/prospectosProveedor.js) — sigue siendo
// una acción poco frecuente, no necesita Postgres para esto.
const DATA_DIR = path.join(__dirname, '../../data');
const FILE_PROPUESTAS = path.join(DATA_DIR, 'capacity-allocation-propuestas.json');
let propuestasDb = {};
try { if (fs.existsSync(FILE_PROPUESTAS)) propuestasDb = JSON.parse(fs.readFileSync(FILE_PROPUESTAS, 'utf8')); }
catch (e) { console.error('[capacityAllocation] No se pudo leer propuestas guardadas, se arranca vacío:', e.message); }
function guardarPropuestasEnDisco() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE_PROPUESTAS + '.tmp', JSON.stringify(propuestasDb, null, 2));
    fs.renameSync(FILE_PROPUESTAS + '.tmp', FILE_PROPUESTAS);
  } catch (e) { console.error('[capacityAllocation] Error guardando propuestas:', e.message); }
}
const guardarPropuesta = (folio, propuesta) => {
  propuestasDb[folio] = { ...propuesta, folio, generadaEn: new Date().toISOString(), confirmada: false };
  guardarPropuestasEnDisco();
  return propuestasDb[folio];
};
const obtenerPropuesta = folio => propuestasDb[folio] || null;

// Candado por folio — ver nota de la corrección de concurrencia en
// confirmarPropuestaGuardada más abajo. Mismo patrón de promesa encadenada
// que contactos.js (Fase 1, encolarPorTelefono).
const _colaConfirmacion = new Map();
function encolarPorFolio(folio, fn) {
  const anterior = _colaConfirmacion.get(folio) || Promise.resolve();
  const turno = anterior.catch(() => {}).then(fn);
  _colaConfirmacion.set(folio, turno);
  return turno.finally(() => { if (_colaConfirmacion.get(folio) === turno) _colaConfirmacion.delete(folio); });
}

// Cuando un proveedor no tiene techo declarado (perfil_operativo sin
// capacidad_ofrecida/semanal vigente), "no inventar disponibilidad" obliga a
// no asumir que puede dar más de esto por default — se le puede pedir UNA
// unidad con confianza razonable (ya está en el ranking, cubre la ruta),
// pero nunca una cantidad arbitraria sin respaldo.
const UNIDADES_DEFAULT_SIN_TECHO = Number(process.env.SOFIA_ALLOCATION_UNIDADES_SIN_TECHO || 1);
// Evita depender de un solo proveedor más de lo necesario — tope por
// proveedor como % de la solicitud total, salvo que de verdad sea la única
// opción viable (ver "se permite exceder el límite" más abajo).
const MAX_PORCENTAJE_UN_PROVEEDOR = Number(process.env.SOFIA_ALLOCATION_MAX_PORCENTAJE_PROVEEDOR || 0.5);

// ── Propuesta de distribución — función PURA, nunca reserva nada ───────────
async function proponerDistribucion({ origen, destino, tipoUnidad, fecha, folio, unidadesSolicitadas, candidatos }) {
  if (!Number.isInteger(unidadesSolicitadas) || unidadesSolicitadas < 1) throw new Error('unidadesSolicitadas debe ser un entero de al menos 1');
  if (!Array.isArray(candidatos) || !candidatos.length) return { unidadesSolicitadas, unidadesPropuestas: 0, unidadesFaltantes: unidadesSolicitadas, cubiertaCompleta: false, distribucion: [], alternativas: [], explicacion: ['No hay ningún candidato que evaluar para esta ruta.'] };

  const ranking = await supplierScore.generarRanking({ origen, destino, tipoUnidad, folio }, candidatos);
  const limitePorProveedor = Math.max(1, Math.ceil(unidadesSolicitadas * MAX_PORCENTAJE_UN_PROVEEDOR));

  const distribucion = [];
  const evaluados = []; // para armar alternativas después, incluye a los que no entraron
  let faltantes = unidadesSolicitadas;

  for (const r of ranking) {
    const restante = await capacityCommitmentManager.capacidadRestante(r.telefono, fecha).catch(() => null);
    const sinTechoDeclarado = restante == null;
    const disponibleReal = sinTechoDeclarado ? UNIDADES_DEFAULT_SIN_TECHO : restante;
    evaluados.push({ ...r, disponibleReal, sinTechoDeclarado });
    if (faltantes <= 0 || disponibleReal <= 0) continue;

    // Primera pasada: respeta el tope por proveedor. Si al final de rankear
    // a TODOS no se alcanzó a cubrir con ese tope, una segunda pasada (más
    // abajo) permite excederlo — nunca al revés: concentrar de más solo
    // cuando de verdad hace falta para cubrir la solicitud.
    const unidades = Math.min(faltantes, disponibleReal, limitePorProveedor);
    if (unidades <= 0) continue;
    distribucion.push({ telefono: r.telefono, nombre: r.nombre, unidadesPropuestas: unidades, unidadesDisponiblesDeclaradas: sinTechoDeclarado ? null : disponibleReal, sinTechoDeclarado, score: r.score, nivelHistorial: r.nivelHistorial, tipoMatchRuta: r.tipoMatchRuta, explicacion: r.explicacion });
    faltantes -= unidades;
  }

  // Segunda pasada — si con el tope por proveedor no alcanzó a cubrirse, se
  // les pide más (hasta su disponible real) a los mismos ya elegidos, en el
  // mismo orden de prioridad, ANTES de recurrir a un proveedor nuevo peor
  // rankeado — se prioriza ampliar con quien ya demostró mejor score.
  if (faltantes > 0) {
    for (const fila of distribucion) {
      if (faltantes <= 0) break;
      const ev = evaluados.find(e => e.telefono === fila.telefono);
      const margen = ev.disponibleReal - fila.unidadesPropuestas;
      if (margen <= 0) continue;
      const extra = Math.min(faltantes, margen);
      fila.unidadesPropuestas += extra;
      fila.limiteConcentracionExcedido = true;
      faltantes -= extra;
    }
  }

  const alternativas = evaluados
    .filter(e => !distribucion.some(d => d.telefono === e.telefono))
    .slice(0, 5)
    .map(e => ({ telefono: e.telefono, nombre: e.nombre, score: e.score, disponibleReal: e.disponibleReal, sinTechoDeclarado: e.sinTechoDeclarado, motivoNoIncluido: e.disponibleReal <= 0 ? 'sin capacidad restante conocida' : 'no hizo falta para cubrir la solicitud' }));

  const unidadesPropuestas = unidadesSolicitadas - faltantes;
  const resultado = {
    unidadesSolicitadas, unidadesPropuestas, unidadesFaltantes: faltantes,
    cubiertaCompleta: faltantes === 0,
    distribucion,
    alternativas,
    // CORRECCIÓN (01-dic-2026, auditoría final): el contexto (origen/destino/
    // fecha/tipoUnidad) se guarda JUNTO con la propuesta — antes se perdía,
    // y confirmarPropuestaGuardada(folio) (lo único que el endpoint admin le
    // manda, sin más datos) terminaba llamando a reservarCapacidad() con
    // fecha=undefined, lo que en Postgres tronaba con un error real de
    // columna demasiado angosta (ver capacityCommitmentManager.js). Ahora
    // confirmarPropuestaGuardada usa este contexto guardado si el llamador
    // no manda uno explícito.
    contexto: { origen, destino, tipoUnidad, fecha },
    explicacion: [
      `Se propone cubrir ${unidadesPropuestas} de ${unidadesSolicitadas} unidad(es) solicitadas entre ${distribucion.length} proveedor(es).`,
      faltantes > 0 ? `Quedan ${faltantes} unidad(es) sin cubrir con la capacidad real conocida hoy.` : 'Solicitud cubierta por completo con capacidad real/declarada.',
    ],
  };
  if (folio) guardarPropuesta(folio, resultado);
  // Observabilidad (pedido explícito del usuario, Fase 4.5, punto 6): qué
  // capacidad se usó, con qué entrada y qué salió — nunca solo el número.
  feed({ tipo: 'CAPACITY_ALLOCATION', mensaje: `Folio ${folio || '(sin folio)'} (${origen} → ${destino}): ${resultado.explicacion.join(' ')}`, metadata: { folio, origen, destino, tipoUnidad, unidadesSolicitadas, distribucion: distribucion.map(d => ({ telefono: d.telefono, nombre: d.nombre, unidades: d.unidadesPropuestas })) } });
  return resultado;
}

// ── Ejecución — UNA llamada a capacityCommitmentManager por proveedor, bajo
// el MISMO folio. Nunca all-or-nothing entre proveedores: si uno falla (por
// ejemplo, perdió una carrera real contra otra solicitud concurrente), los
// demás que sí se alcanzaron a confirmar se quedan confirmados — se
// reporta cuál faltó y por qué, para que el equipo decida (no se revierte
// solo una asignación real por el fallo de otra).
async function confirmarDistribucion(folio, distribucionAprobada, { fecha, origen, destino, tipoUnidad } = {}) {
  const resultados = [];
  for (const fila of distribucionAprobada) {
    try {
      const r = await capacityCommitmentManager.reservarCapacidad({ folio, proveedorTelefono: fila.telefono, fecha, origen, destino, tipoUnidad, unidades: fila.unidadesPropuestas, estadoInicial: 'confirmado' });
      resultados.push({ telefono: fila.telefono, nombre: fila.nombre, unidades: fila.unidadesPropuestas, ok: r.ok, motivo: r.ok ? null : r.motivo });
    } catch (e) {
      resultados.push({ telefono: fila.telefono, nombre: fila.nombre, unidades: fila.unidadesPropuestas, ok: false, motivo: e.message });
    }
  }
  const confirmados = resultados.filter(r => r.ok);
  const resultado = {
    ok: confirmados.length === distribucionAprobada.length,
    confirmados: confirmados.length,
    total: distribucionAprobada.length,
    unidadesConfirmadas: confirmados.reduce((s, r) => s + r.unidades, 0),
    resultados,
  };
  // CORRECCIÓN (auditoría final): solo se marca "confirmada" en éxito TOTAL.
  // Con una falla parcial, se deja "confirmada:false" a propósito — los
  // proveedores que SÍ se lograron quedan reservados de verdad (el dedup
  // por folio+proveedor de capacityCommitmentManager evita que un reintento
  // los duplique), y el equipo puede reintentar la MISMA propuesta para que
  // solo se vuelva a intentar lo que faltó. Antes esto quedaba "atorado"
  // para siempre tras cualquier falla parcial.
  if (propuestasDb[folio]) {
    propuestasDb[folio].confirmada = resultado.ok;
    propuestasDb[folio].ultimoIntentoEn = new Date().toISOString();
    propuestasDb[folio].resultadoConfirmacion = resultado;
    guardarPropuestasEnDisco();
  }
  feed({ tipo: 'CAPACITY_ALLOCATION', mensaje: `Folio ${folio}: distribución confirmada con ${confirmados.length} de ${distribucionAprobada.length} proveedor(es) (${resultado.unidadesConfirmadas} unidad(es) reales) — ${resultados.filter(r => !r.ok).map(r => `${r.nombre}: ${r.motivo}`).join('; ') || 'sin fallos'}`, metadata: { folio, resultados } });
  return resultado;
}

// Confirma usando la propuesta YA guardada por folio (no hay que volver a
// mandar el reparto completo) — este es el punto que debe llamar el flujo
// de aprobación humana existente (nunca se confirma solo).
//
// CORRECCIÓN (auditoría final, 01-dic-2026): antes esto hacía "revisar si ya
// está confirmada" y "confirmar" como dos pasos separados — dos llamadas
// simultáneas (doble clic, o un reintento automático que coincide) podían
// pasar las dos la revisión antes de que cualquiera marcara "confirmada",
// y las dos intentaban reservar. El candado de capacityCommitmentManager ya
// evitaba que se DUPLICARA la reserva real, pero el folio quedaba
// confirmándose dos veces en paralelo (feed duplicado, trabajo de más). Se
// encola por folio para que la segunda llamada vea de verdad el resultado
// de la primera antes de decidir si hace falta algo.
async function confirmarPropuestaGuardada(folio, opts = {}) {
  return encolarPorFolio(folio, async () => {
    const propuesta = obtenerPropuesta(folio);
    if (!propuesta) return { ok: false, motivo: 'propuesta_no_encontrada' };
    if (propuesta.confirmada) return { ok: false, motivo: 'ya_confirmada' };
    // El llamador típico (el endpoint admin) solo manda el folio — se usa el
    // contexto que quedó guardado con la propuesta, con lo que el llamador
    // sí haya mandado explícito tomando prioridad.
    const contexto = { ...(propuesta.contexto || {}), ...opts };
    return confirmarDistribucion(folio, propuesta.distribucion, contexto);
  });
}

module.exports = { proponerDistribucion, confirmarDistribucion, confirmarPropuestaGuardada, obtenerPropuesta };
