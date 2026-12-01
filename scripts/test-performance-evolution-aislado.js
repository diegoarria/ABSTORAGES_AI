#!/usr/bin/env node
// ── Prueba AISLADA — Supplier Performance Evolution (Fase 4.5) ──────────────
// Pedido explícito del usuario (01-dic-2026, punto 4): validar mejoras Y
// deterioros entre dos períodos con datos históricos FECHADOS, sin tocar
// data/sofia-operacion.json.
//
// Usa el hook _INTERNO_reemplazarTodas/_INTERNO_restaurarTodas que se
// agregó a colocaciones.js SOLO para pruebas (ver comentario ahí) — permite
// que estadisticas() (y por lo tanto supplierPerformanceEvolution.evolucion())
// trabaje sobre historial ficticio con fechas reales de hace 30-60 días,
// sin escribir nada en disco ni dejar folios de prueba permanentes.
const colocaciones = require('../backend/services/colocaciones');
const supplierPerformanceEvolution = require('../backend/services/supplierPerformanceEvolution');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const TEL = '+528190000200';
const tel10 = colocaciones.tel10(TEL);
const ahora = Date.now();
const haceDias = n => new Date(ahora - n * 86400000).toISOString();

function folio(id, { diasAtras, retraso, cargado }) {
  return {
    folio: id, origen: 'Ciudadtest Evo Alfa', destino: 'Ciudadtest Evo Beta',
    ganador: { tel: TEL, nombre: 'Proveedor Evolución Ficticio' },
    estado: 'colocado', creada: haceDias(diasAtras), colocadoEn: haceDias(diasAtras),
    hitos: cargado ? { cargado: { en: haceDias(diasAtras - 1) } } : {},
    retrasos: retraso ? [{ detalle: 'retraso de prueba', en: haceDias(diasAtras) }] : [],
    proveedores: { [tel10]: { tel: TEL, contactadoEn: haceDias(diasAtras + 1), respondioEn: haceDias(diasAtras), estado: 'acepto' } },
  };
}

async function main() {
  console.log('── Prueba aislada: Supplier Performance Evolution ───────────\n');

  // ═══ Escenario 1: MEJORA real — mal hace 45-55 días, bien hace 5-10 días ═
  const historialMejora = [
    folio('EVO-M-ANTES-1', { diasAtras: 55, retraso: true, cargado: false }),
    folio('EVO-M-ANTES-2', { diasAtras: 48, retraso: true, cargado: false }),
    folio('EVO-M-RECIENTE-1', { diasAtras: 8, retraso: false, cargado: true }),
    folio('EVO-M-RECIENTE-2', { diasAtras: 5, retraso: false, cargado: true }),
  ];
  colocaciones._INTERNO_reemplazarTodas(() => historialMejora);
  try {
    const evolMejora = supplierPerformanceEvolution.evolucion(TEL);
    assert(evolMejora.suficienteHistorial === true, 'Con 2 colocados fechados en cada ventana, hay suficiente historial para comparar (datos ficticios pero reales en la fórmula)');
    assert(evolMejora.anterior.retraso === 2 && evolMejora.reciente.retraso === 0, `Los conteos crudos reflejan el historial fechado real (anterior.retraso=${evolMejora.anterior.retraso}, reciente.retraso=${evolMejora.reciente.retraso})`);
    assert(evolMejora.anterior.cumplido === 0 && evolMejora.reciente.cumplido === 2, `El cumplimiento (hito "cargado") también refleja las fechas reales (anterior.cumplido=${evolMejora.anterior.cumplido}, reciente.cumplido=${evolMejora.reciente.cumplido})`);
    assert(evolMejora.cambios.some(c => c.aspecto === 'cumplimiento' && c.direccion === 'mejora'), 'Se detecta la MEJORA real en cumplimiento entre los dos períodos fechados');
    assert(evolMejora.cambios.some(c => c.aspecto === 'retrasos' && c.direccion === 'deterioro') === false, 'No marca falsamente un "deterioro" en retrasos cuando los retrasos bajaron de 2 a 0');
  } finally {
    colocaciones._INTERNO_restaurarTodas();
  }

  // ═══ Escenario 2: DETERIORO real — bien hace 45-55 días, mal hace 5-10 días ═
  const historialDeterioro = [
    folio('EVO-D-ANTES-1', { diasAtras: 55, retraso: false, cargado: true }),
    folio('EVO-D-ANTES-2', { diasAtras: 48, retraso: false, cargado: true }),
    folio('EVO-D-RECIENTE-1', { diasAtras: 8, retraso: true, cargado: false }),
    folio('EVO-D-RECIENTE-2', { diasAtras: 5, retraso: true, cargado: false }),
  ];
  colocaciones._INTERNO_reemplazarTodas(() => historialDeterioro);
  try {
    const evolDeterioro = supplierPerformanceEvolution.evolucion(TEL);
    assert(evolDeterioro.suficienteHistorial === true, '(escenario deterioro) también hay suficiente historial fechado para comparar');
    assert(evolDeterioro.cambios.some(c => c.aspecto === 'cumplimiento' && c.direccion === 'deterioro'), 'Se detecta el DETERIORO real en cumplimiento (antes cumplía, ahora no)');
    assert(evolDeterioro.cambios.some(c => c.aspecto === 'retrasos' && c.direccion === 'deterioro'), 'Se detecta el aumento real de retrasos (cancelaciones recurrentes) entre períodos');
  } finally {
    colocaciones._INTERNO_restaurarTodas();
  }

  // ═══ Escenario 3: sin cambios reales — no se inventa ni mejora ni deterioro ═
  const historialEstable = [
    folio('EVO-E-ANTES-1', { diasAtras: 55, retraso: false, cargado: true }),
    folio('EVO-E-ANTES-2', { diasAtras: 48, retraso: false, cargado: true }),
    folio('EVO-E-RECIENTE-1', { diasAtras: 8, retraso: false, cargado: true }),
    folio('EVO-E-RECIENTE-2', { diasAtras: 5, retraso: false, cargado: true }),
  ];
  colocaciones._INTERNO_reemplazarTodas(() => historialEstable);
  try {
    const evolEstable = supplierPerformanceEvolution.evolucion(TEL);
    assert(evolEstable.cambios.length === 0 || !evolEstable.cambios.some(c => c.aspecto === 'cumplimiento'), 'Un proveedor con desempeño ESTABLE entre períodos no genera un cambio de cumplimiento inventado');
  } finally {
    colocaciones._INTERNO_restaurarTodas();
  }

  // ═══ Verificación de que el hook de verdad se restauró (no queda "pegado") ═
  const evolDespuesDeRestaurar = supplierPerformanceEvolution.evolucion(TEL);
  assert(evolDespuesDeRestaurar.suficienteHistorial === false, 'Tras restaurar, colocaciones.js vuelve a ver SOLO datos reales (este teléfono ficticio ya no tiene historial)');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  console.log('(nada se escribió en data/sofia-operacion.json — todo corrió sobre el hook de prueba en memoria)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(e => { console.error('Error:', e); colocaciones._INTERNO_restaurarTodas(); process.exit(1); });
