#!/usr/bin/env node
// ── Pruebas FASE 4 — módulos complementarios (prioridades 3 a 8) ────────────
// Supplier Reactivation, Exception Management, Concentration Analysis,
// Capacity Forecasting, Availability Prediction, Supplier Performance
// Evolution. Pedido explícito del usuario (01-dic-2026, section 11):
// reactivación duplicada, cancelaciones y alternativas, concentración
// excesiva, demanda histórica, predicciones con historial insuficiente.
//
// El historial de colocaciones.js se simula interceptando colocaciones.todas()
// (y, donde hace falta, marcarAviso) SOLO en memoria de este proceso —
// nunca se escribe en data/sofia-operacion.json (sin función de borrado,
// no se puede limpiar después). Ciudades ficticias para no mezclar con los
// 374 proveedores reales de producción (lección de test-route-coverage.js).
const contactos = require('../backend/services/contactos');
const colocaciones = require('../backend/services/colocaciones');
const supplierReactivation = require('../backend/services/supplierReactivation');
const exceptionManagement = require('../backend/services/exceptionManagement');
const concentrationAnalysis = require('../backend/services/concentrationAnalysis');
const capacityForecasting = require('../backend/services/capacityForecasting');
const availabilityPrediction = require('../backend/services/availabilityPrediction');
const supplierPerformanceEvolution = require('../backend/services/supplierPerformanceEvolution');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const contactosCreados = [];
async function alta(nombre, telefono, { capacidad, rutas } = {}) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'alta de prueba FASE 4', canal: 'test' });
  contactosCreados.push(c.id);
  if (rutas || capacidad != null) await contactos.actualizarPerfilOperativo(telefono, 'sofia', { ...(rutas ? { rutas } : {}), ...(capacidad != null ? { capacidad_ofrecida: capacidad } : {}) }, { confianza: 'declarado', fuente: 'test' });
  return c;
}

async function main() {
  console.log('── Pruebas FASE 4: módulos complementarios (3–8) ────────────\n');

  const ORIGEN = 'Ciudadtest Comp Alfa', DESTINO = 'Ciudadtest Comp Beta';

  // ════ 5. Concentration Analysis — concentración excesiva ═══════════════
  const provA = await alta('Proveedor Concentrado FASE4', '+528190000100');
  const provB = await alta('Proveedor Minoritario FASE4', '+528190000101');
  const folioFalso = (folio, ganadorTel, ganadorNombre, origen = ORIGEN, destino = DESTINO) => ({ folio, origen, destino, ganador: { tel: ganadorTel, nombre: ganadorNombre }, proveedores: {}, estado: 'colocado', creada: new Date().toISOString(), colocadoEn: new Date().toISOString() });
  const historialConcentrado = [
    folioFalso('F1', provA.telefono, provA.nombre_completo), folioFalso('F2', provA.telefono, provA.nombre_completo),
    folioFalso('F3', provA.telefono, provA.nombre_completo), folioFalso('F4', provA.telefono, provA.nombre_completo),
    folioFalso('F5', provB.telefono, provB.nombre_completo),
  ];
  const todasOriginal = colocaciones.todas;
  colocaciones.todas = () => historialConcentrado;
  try {
    const conc = concentrationAnalysis.analizarConcentracion({ origen: ORIGEN, destino: DESTINO });
    assert(conc.total === 5, 'Cuenta el total real de operaciones en la ruta (5)');
    assert(conc.proveedorMasConcentrado.nombre === provA.nombre_completo && conc.proveedorMasConcentrado.porcentaje === 0.8, `El proveedor con 4 de 5 operaciones (80%) se identifica como el más concentrado (dio ${conc.proveedorMasConcentrado?.porcentaje})`);
    assert(conc.riesgo === 'alto', 'Con 80% de concentración, el riesgo se marca "alto"');
    assert(conc.recomendacion && conc.recomendacion.includes('diversificar') || conc.recomendacion.includes('divers'), 'La recomendación sugiere diversificar, no solo reporta el número');

    // ════ 6. Capacity Forecasting — demanda histórica + déficit ═══════════
    const pronostico = await capacityForecasting.pronosticar(ORIGEN, DESTINO);
    // Solo 1 "semana" de datos sintéticos (todos "ahora") → historial insuficiente por diseño (MIN_SEMANAS_HISTORIAL=2 default)
    assert(pronostico.suficienteHistorial === false, 'Con datos concentrados en una sola semana, NO se inventa un pronóstico (historial insuficiente real)');
  } finally {
    colocaciones.todas = todasOriginal;
  }

  // Ahora con 3 "semanas" distintas de demanda, para probar el pronóstico de verdad
  const haceUnaSemana = new Date(Date.now() - 7 * 86400000).toISOString();
  const haceDosSemanas = new Date(Date.now() - 14 * 86400000).toISOString();
  const historialVariasSemanas = [
    { ...folioFalso('F10', provA.telefono, provA.nombre_completo), creada: new Date().toISOString() },
    { ...folioFalso('F11', provA.telefono, provA.nombre_completo), creada: new Date().toISOString() },
    { ...folioFalso('F12', provA.telefono, provA.nombre_completo), creada: haceUnaSemana },
    { ...folioFalso('F13', provA.telefono, provA.nombre_completo), creada: haceDosSemanas },
  ];
  colocaciones.todas = () => historialVariasSemanas;
  try {
    const pronostico2 = await capacityForecasting.pronosticar(ORIGEN, DESTINO);
    assert(pronostico2.suficienteHistorial === true && pronostico2.semanasConDatos === 3, `Con demanda en 3 semanas distintas, SÍ calcula un pronóstico (dio semanasConDatos=${pronostico2.semanasConDatos})`);
    assert(typeof pronostico2.promedioSemanal === 'number', 'El promedio semanal es un número calculado, no un texto fijo');
  } finally {
    colocaciones.todas = todasOriginal;
  }

  // ════ 7. Availability Prediction — historial insuficiente vs. suficiente ═
  const predSinHistorial = availabilityPrediction.predecirDisponibilidad('+528199990000');
  assert(predSinHistorial.suficienteHistorial === false && predSinHistorial.diasHabituales === null, 'Un proveedor sin historial de aceptaciones da "historial insuficiente", nunca un patrón inventado');
  assert(predSinHistorial.tipo === 'prediccion', 'El resultado siempre se etiqueta como "prediccion" — nunca se confunde con disponibilidad confirmada');

  const historialAceptos = {};
  historialAceptos.todas = () => Array.from({ length: 6 }, (_, i) => ({
    folio: `FP${i}`, origen: ORIGEN, destino: DESTINO, ganador: null, estado: 'buscando', creada: new Date().toISOString(),
    proveedores: { [colocaciones.tel10(provA.telefono)]: { tel: provA.telefono, estado: 'acepto', respondioEn: new Date(Date.UTC(2026, 10, 2 + i * 7, 10)).toISOString(), contactadoEn: new Date(Date.UTC(2026, 10, 2 + i * 7, 9)).toISOString() } },
  }));
  colocaciones.todas = historialAceptos.todas;
  try {
    const predConHistorial = availabilityPrediction.predecirDisponibilidad(provA.telefono);
    assert(predConHistorial.suficienteHistorial === true && predConHistorial.muestras === 6, `Con 6 aceptaciones reales, SÍ arma una predicción (dio muestras=${predConHistorial.muestras})`);
    assert(Array.isArray(predConHistorial.diasHabituales) && predConHistorial.diasHabituales.length > 0, 'La predicción trae días habituales concretos, no un texto genérico');
  } finally {
    colocaciones.todas = todasOriginal;
  }

  // ════ 8. Performance Evolution ══════════════════════════════════════════
  // LÍMITE HONESTO: colocaciones.js no tiene función de borrado y su
  // estadisticas() usa una referencia interna a todas() que NO se puede
  // interceptar sobreescribiendo colocaciones.todas (ese override solo
  // afecta a quien llama a colocaciones.todas() directamente, como
  // capacityForecasting.js — no a estadisticas(), que usa su propio closure
  // interno). No hay forma de probar el escenario "mejora/deterioro real"
  // de punta a punta sin escribir folios permanentes en
  // data/sofia-operacion.json. Aquí se prueba lo que SÍ se puede probar sin
  // ensuciar producción: que la nueva ventana {desde,hasta} de
  // colocaciones.estadisticas() no truena y da el mismo resultado neutro de
  // siempre para un teléfono sin historial, y que evolucion() reporta
  // "historial insuficiente" en vez de inventar una comparación.
  const stSinVentana = colocaciones.estadisticas('+528199999998');
  const stConVentana = colocaciones.estadisticas('+528199999998', { desde: '2026-01-01', hasta: '2026-06-01' });
  assert(stSinVentana.puntaje === stConVentana.puntaje && stSinVentana.contactado === 0, 'La ventana {desde,hasta} no rompe estadisticas() — un teléfono sin historial da el mismo resultado neutro con o sin ventana');
  const evolSinHistorial = supplierPerformanceEvolution.evolucion('+528199999998');
  assert(evolSinHistorial.suficienteHistorial === false, 'Sin historial real en ninguna de las dos ventanas, evolucion() reporta "insuficiente" — nunca inventa una tendencia');

  // ════ 4. Exception Management — alternativas excluyendo ya intentados ══
  const provC = await alta('Proveedor Alternativa FASE4', '+528190000102', { rutas: [{ origen: ORIGEN, destino: DESTINO, frecuencia: 'frecuente' }] });
  const alternativas = await exceptionManagement.buscarAlternativas({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', folio: 'TEST-EXC', excluirTelefonos: [provA.telefono, provB.telefono] });
  assert(!alternativas.some(a => a.telefono === provA.telefono || a.telefono === provB.telefono), 'buscarAlternativas() NUNCA repite a quien ya se intentó (los excluidos de verdad quedan fuera)');
  assert(alternativas.some(a => a.telefono === provC.telefono), 'Sí encuentra un candidato real con ruta declarada que no se había intentado');

  // revisarFoliosSinUnidad() — se interceptan todas()/marcarAviso() para no
  // tocar el archivo real (sin función de borrado para folios de prueba).
  const marcarAvisoOriginal = colocaciones.marcarAviso;
  const avisosMarcados = [];
  colocaciones.marcarAviso = (folio, clave) => avisosMarcados.push({ folio, clave });
  colocaciones.todas = () => [{ folio: 'TEST-SIN-UNIDAD', origen: ORIGEN, destino: DESTINO, tipo_unidad: 'caja seca', estado: 'sin_unidad', avisos: {}, proveedores: { [colocaciones.tel10(provA.telefono)]: { tel: provA.telefono } } }];
  try {
    const revisión = await exceptionManagement.revisarFoliosSinUnidad();
    assert(revisión.length === 1 && revisión[0].folio === 'TEST-SIN-UNIDAD', 'Detecta el folio sin unidad y le busca alternativas');
    assert(!revisión[0].alternativas.some(a => a.telefono === provA.telefono), 'Al folio sin unidad NO se le vuelve a sugerir el proveedor que YA se le había contactado');
    assert(avisosMarcados.some(a => a.folio === 'TEST-SIN-UNIDAD' && a.clave === 'excepcionAlternativas'), 'Marca el aviso (reusa colocaciones.marcarAviso, no un campo nuevo) para no re-alertar el mismo folio en bucle');
  } finally {
    colocaciones.todas = todasOriginal;
    colocaciones.marcarAviso = marcarAvisoOriginal;
  }

  // ════ 3. Supplier Reactivation — no duplica (reusa el candado de Fase 3) ═
  const provReactivar = await alta('Proveedor Reactivar FASE4', '+528190000103', { rutas: [{ origen: 'Ciudadtest React Alfa', destino: 'Ciudadtest React Beta', frecuencia: 'frecuente' }], capacidad: 2 });
  const realReactivar = await contactos.buscarPorTelefono(provReactivar.telefono, 'sofia');
  realReactivar.fecha_ultimo_contacto = new Date(Date.now() - 90 * 86400000).toISOString(); // inactivo hace 90 días

  colocaciones.todas = () => [{ folio: 'FR1', origen: 'Ciudadtest React Alfa', destino: 'Ciudadtest React Beta', ganador: { tel: provReactivar.telefono, nombre: provReactivar.nombre_completo }, estado: 'colocado', creada: new Date().toISOString(), proveedores: {} }];
  try {
    const candidatos1 = await supplierReactivation.candidatosReactivacion();
    const estaDentro1 = candidatos1.some(c => c.contacto.id === provReactivar.id);
    assert(estaDentro1, 'Un proveedor inactivo con historial real en una ruta débil SÍ aparece como candidato de reactivación');

    // Simula que ya se le mandó un seguimiento hace un momento (mismo
    // candado atómico de Fase 3 — anti-duplicado real, no uno nuevo).
    await contactos.marcarSeguimientoRelacionSiCorresponde(provReactivar.id, 14);
    const candidatos2 = await supplierReactivation.candidatosReactivacion();
    assert(!candidatos2.some(c => c.contacto.id === provReactivar.id), 'Después de un seguimiento reciente, el MISMO proveedor NO se vuelve a proponer — reactivación duplicada evitada reusando el candado de Fase 3, no uno paralelo');
  } finally {
    colocaciones.todas = todasOriginal;
  }

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error:', e);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  process.exit(1);
});
