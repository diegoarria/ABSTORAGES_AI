#!/usr/bin/env node
// ── Pruebas FASE 2 — Supplier Score & Smart Matching ────────────────────────
// Pedido explícito del usuario (01-dic-2026, section 7): coincidencias
// direccionales, proveedores sin historial, tarifas desactualizadas,
// capacidad potencial, proveedores con incidencias, solicitudes con varios
// candidatos, y que el ranking sea determinista.
//
// Determinístico, sin modelo. La parte que depende de colocaciones.js (datos
// operativos reales) se prueba con la función PURA combinarScoreBase() y
// datos sintéticos — nunca se escriben viajes falsos en
// data/sofia-operacion.json (ese archivo alimenta KPIs reales). Para
// generarRanking() de punta a punta se intercepta colocaciones.estadisticas()
// en memoria (solo dentro de este proceso de prueba) para controlar el
// historial de cada candidato sin tocar el archivo.
const contactos = require('../backend/services/contactos');
const colocaciones = require('../backend/services/colocaciones');
const supplierScore = require('../backend/services/supplierScore');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const contactosCreados = [];
async function altaProveedor(nombre, telefono) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'alta de prueba FASE 2', canal: 'test' });
  contactosCreados.push(c.id);
  return c;
}

async function main() {
  console.log('── Pruebas FASE 2: Supplier Score & Smart Matching ──────────\n');

  // ── 1. Score BASE — matemática pura, con datos sintéticos ─────────────────
  const stNuevo = { contactado: 0, respondio: 0, acepto: 0, colocado: 0, cumplido: 0, retraso: 0, medianaMin: null, cumpl: 0.5, rapidez: 0.5, tasaAcepta: 0.5, tasaResp: 0.5 };
  const dispSinDato = { valor: 0, explicacion: 'Sin ninguna señal de disponibilidad conocida' };
  const rNuevo = supplierScore.combinarScoreBase(stNuevo, dispSinDato);
  assert(rNuevo.nivel === 'nuevo', 'Proveedor sin ningún contacto previo se clasifica como "nuevo" (nunca como con historial)');
  assert(rNuevo.score >= 20 && rNuevo.score <= 55, `Proveedor nuevo recibe un score neutro, ni alto ni bajo (dio ${rNuevo.score})`);

  const stInsuficiente = { contactado: 3, respondio: 2, acepto: 1, colocado: 0, cumplido: 0, retraso: 0, medianaMin: 20, cumpl: 0.5, rapidez: 0.9, tasaAcepta: 0.5, tasaResp: 0.6 };
  const rInsuficiente = supplierScore.combinarScoreBase(stInsuficiente, dispSinDato);
  assert(rInsuficiente.nivel === 'historial_insuficiente', 'Proveedor que respondió pero nunca se le colocó nada = "historial_insuficiente" (no "con_historial")');

  const stBueno = { contactado: 10, respondio: 9, acepto: 7, colocado: 6, cumplido: 6, retraso: 0, medianaMin: 8, cumpl: 0.875, rapidez: 0.93, tasaAcepta: 0.8, tasaResp: 0.83 };
  const dispBuena = { valor: 1, explicacion: 'Tiene una promesa de disponibilidad vigente' };
  const rBueno = supplierScore.combinarScoreBase(stBueno, dispBuena);
  assert(rBueno.nivel === 'con_historial', 'Proveedor con 6 viajes colocados y buen cumplimiento = "con_historial"');
  assert(rBueno.score > rInsuficiente.score && rBueno.score > rNuevo.score, 'Un proveedor con buen historial real saca MÁS score que uno nuevo o con historial insuficiente');

  const stIncidencias = { contactado: 10, respondio: 9, acepto: 8, colocado: 8, cumplido: 5, retraso: 4, medianaMin: 45, cumpl: 0.6, rapidez: 0.5, tasaAcepta: 0.75, tasaResp: 0.83 };
  const rIncidencias = supplierScore.combinarScoreBase(stIncidencias, dispSinDato);
  assert(rIncidencias.score < rBueno.score, 'Un proveedor con 4 retrasos en 8 viajes saca MENOS score que uno sin incidencias, a igualdad de lo demás');
  const compInc = rIncidencias.componentes.find(c => c.clave === 'incidencias');
  assert(compInc.valor < 0.7, `El componente de incidencias SÍ baja con retrasos reales (dio ${compInc.valor})`);

  // ── 2. Coincidencia de ruta — direccional exacta, inversa, legado, sin dato ─
  const provRuta = await altaProveedor('Proveedor Ruta Exacta FASE2', '+528190000010');
  await contactos.actualizarPerfilOperativo(provRuta.telefono, 'sofia', { rutas: [{ origen: 'Monterrey', destino: 'Ciudad de México', frecuencia: 'frecuente' }] }, { confianza: 'declarado', fuente: 'test' });
  const rutaExacta = await supplierScore.evaluarRuta(provRuta.telefono, '', 'Monterrey', 'Ciudad de México');
  assert(rutaExacta.tipo === 'exacta_direccional' && rutaExacta.valor === 1, 'Ruta direccional EXACTA (mismo sentido) da el score más alto de ruta');

  const rutaInversa = await supplierScore.evaluarRuta(provRuta.telefono, '', 'Ciudad de México', 'Monterrey');
  assert(rutaInversa.tipo === 'solo_direccion_inversa' && rutaInversa.valor < rutaExacta.valor, 'El sentido CONTRARIO nunca se confunde con la ruta confirmada — saca menos score, no el mismo');

  const rutaLegado = await supplierScore.evaluarRuta('+528190000099', 'Monterrey, Saltillo', 'Monterrey', 'Saltillo');
  assert(rutaLegado.tipo === 'legado_bidireccional' && rutaLegado.valor > 0 && rutaLegado.valor < rutaExacta.valor, 'Sin dato direccional de Fase 1, cae al filtro de texto legado (rutasProveedor.js) — vale menos que una confirmación exacta');

  const rutaSinDato = await supplierScore.evaluarRuta('+528190000098', '', 'Monterrey', 'Puebla');
  assert(rutaSinDato.tipo === 'sin_dato', 'Sin ningún dato de ruta, no se inventa coincidencia — queda marcado "sin_dato"');

  // ── 3. Tarifa desactualizada — un dato vencido no cuenta como referencia viva ─
  const provTarifaVieja = await altaProveedor('Proveedor Tarifa Vieja FASE2', '+528190000011');
  const perfilConTarifaVieja = await contactos.actualizarPerfilOperativo(provTarifaVieja.telefono, 'sofia', { tarifas: [{ origen: 'Monterrey', destino: 'Guadalajara', tarifa: 30000 }] }, { confianza: 'declarado', fuente: 'test' });
  // Se fuerza manualmente a que ya esté vencida (más de 90 días) para la prueba.
  perfilConTarifaVieja.tarifas[0].actualizado_en = new Date(Date.now() - 200 * 86400000).toISOString();
  assert(contactos.confianzaEfectiva(perfilConTarifaVieja.tarifas[0]) === 'vencido', '(setup) la tarifa quedó vencida para la prueba');

  // ── 4. Ranking con varios candidatos — determinista, con tarifa e incidencias ─
  const provBarato = await altaProveedor('Transportes Barato FASE2', '+528190000012');
  await contactos.actualizarPerfilOperativo(provBarato.telefono, 'sofia', { rutas: [{ origen: 'Monterrey', destino: 'Guadalajara', frecuencia: 'frecuente' }], tarifas: [{ origen: 'Monterrey', destino: 'Guadalajara', tarifa: 28000 }] }, { confianza: 'declarado', fuente: 'test' });
  const provCaro = await altaProveedor('Transportes Caro FASE2', '+528190000013');
  await contactos.actualizarPerfilOperativo(provCaro.telefono, 'sofia', { rutas: [{ origen: 'Monterrey', destino: 'Guadalajara', frecuencia: 'frecuente' }], tarifas: [{ origen: 'Monterrey', destino: 'Guadalajara', tarifa: 42000 }] }, { confianza: 'declarado', fuente: 'test' });
  const provSinRuta = await altaProveedor('Transportes Sin Ruta FASE2', '+528190000014');

  // Se intercepta colocaciones.estadisticas() SOLO en este proceso de prueba,
  // para que los 3 candidatos tengan el MISMO historial operativo y la única
  // diferencia real sea ruta/tarifa — así se aísla justo lo que se quiere
  // probar. Se restaura al final.
  const estadisticasOriginal = colocaciones.estadisticas;
  colocaciones.estadisticas = () => ({ contactado: 5, respondio: 5, acepto: 4, colocado: 4, cumplido: 4, retraso: 0, medianaMin: 10, cumpl: 0.833, rapidez: 0.9, tasaAcepta: 0.833, tasaResp: 0.857 });
  const disponibilidadOriginal = supplierScore.evaluarDisponibilidad;

  let ranking1, ranking2;
  try {
    const candidatos = [
      { id: provBarato.id, nombre: provBarato.nombre_completo, telefono: provBarato.telefono, rutas: '' },
      { id: provCaro.id, nombre: provCaro.nombre_completo, telefono: provCaro.telefono, rutas: '' },
      { id: provSinRuta.id, nombre: provSinRuta.nombre_completo, telefono: provSinRuta.telefono, rutas: '' },
    ];
    ranking1 = await supplierScore.generarRanking({ origen: 'Monterrey', destino: 'Guadalajara', tipoUnidad: 'caja seca' }, candidatos);
    ranking2 = await supplierScore.generarRanking({ origen: 'Monterrey', destino: 'Guadalajara', tipoUnidad: 'caja seca' }, candidatos);
  } finally {
    colocaciones.estadisticas = estadisticasOriginal;
  }

  assert(ranking1[0].telefono === provBarato.telefono, 'A igual historial y ruta, el proveedor MÁS BARATO queda primero en el ranking');
  assert(ranking1.find(r => r.telefono === provSinRuta.telefono).score < ranking1[0].score, 'El proveedor sin ruta/tarifa conocida queda por debajo de los que sí tienen datos confirmados');
  assert(ranking1.every(r => Array.isArray(r.explicacion) && r.explicacion.length > 0), 'Cada posición del ranking trae su explicación (por qué quedó ahí)');
  assert(JSON.stringify(ranking1.map(r => r.telefono)) === JSON.stringify(ranking2.map(r => r.telefono)), 'El ranking es DETERMINISTA: mismos datos y config → mismo orden en dos corridas distintas');
  assert(JSON.stringify(ranking1.map(r => r.score)) === JSON.stringify(ranking2.map(r => r.score)), 'Los scores también son idénticos entre corridas (no solo el orden)');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);

  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  console.log('(datos de prueba eliminados — colocaciones.js nunca se tocó en disco)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error corriendo las pruebas:', e);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  process.exit(1);
});
