#!/usr/bin/env node
// ── Pruebas FASE 4 — Intelligent Capacity Allocation ─────────────────────────
// Pedido explícito del usuario (01-dic-2026, section 11): distribución de 10
// unidades entre varios proveedores, solicitud parcialmente cubierta,
// proveedor sin capacidad, concentración excesiva, y confirmación real
// (reutilizando capacityCommitmentManager.js) incluyendo un fallo parcial.
//
// Ciudades FICTICIAS a propósito — data/contactos.json tiene 374 proveedores
// reales de producción; usar nombres reales de rutas contamina los conteos
// (lección de test-route-coverage.js).
const contactos = require('../backend/services/contactos');
const capacityCommitmentManager = require('../backend/services/capacityCommitmentManager');
const capacityAllocation = require('../backend/services/capacityAllocation');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const ORIGEN = 'Ciudadtest Alloc Alfa', DESTINO = 'Ciudadtest Alloc Beta';
const contactosCreados = [];
async function altaConCapacidad(nombre, telefono, capacidad) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'alta de prueba FASE 4', canal: 'test' });
  contactosCreados.push(c.id);
  await contactos.actualizarPerfilOperativo(telefono, 'sofia', { rutas: [{ origen: ORIGEN, destino: DESTINO, frecuencia: 'frecuente' }], ...(capacidad != null ? { capacidad_ofrecida: capacidad } : {}) }, { confianza: 'declarado', fuente: 'test' });
  return c;
}
function candidato(c) { return { id: c.id, nombre: c.nombre_completo, telefono: c.telefono, rutas: '' }; }

async function main() {
  console.log('── Pruebas FASE 4: Intelligent Capacity Allocation ──────────\n');

  // ── 1. Distribución de 10 unidades entre 4 proveedores (ejemplo del brief) ─
  const a = await altaConCapacidad('Proveedor Alloc A', '+528190000080', 4);
  const b = await altaConCapacidad('Proveedor Alloc B', '+528190000081', 3);
  const c = await altaConCapacidad('Proveedor Alloc C', '+528190000082', 2);
  const d = await altaConCapacidad('Proveedor Alloc D', '+528190000083', 1);
  const prop10 = await capacityAllocation.proponerDistribucion({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', unidadesSolicitadas: 10, candidatos: [a, b, c, d].map(candidato) });
  assert(prop10.cubiertaCompleta === true && prop10.unidadesPropuestas === 10, `Con capacidad total exacta (4+3+2+1=10), la solicitud de 10 unidades se cubre por completo (dio ${prop10.unidadesPropuestas})`);
  assert(prop10.distribucion.length === 4, 'Los 4 proveedores participan en la propuesta');
  assert(prop10.distribucion.every(f => f.unidadesPropuestas <= f.unidadesDisponiblesDeclaradas), 'NINGÚN proveedor recibe más unidades de las que de verdad tiene declaradas');
  assert(prop10.distribucion.every(f => typeof f.score === 'number' && Array.isArray(f.explicacion)), 'Cada proveedor en la propuesta trae su score y su explicación (de dónde sale esa cantidad)');
  for (const id of [a.id, b.id, c.id, d.id]) await contactos.eliminarContacto(id);

  // ── 2. Solicitud PARCIALMENTE cubierta ───────────────────────────────────
  const e1 = await altaConCapacidad('Proveedor Parcial 1', '+528190000084', 2);
  const e2 = await altaConCapacidad('Proveedor Parcial 2', '+528190000085', 1);
  const propParcial = await capacityAllocation.proponerDistribucion({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', unidadesSolicitadas: 5, candidatos: [e1, e2].map(candidato) });
  assert(propParcial.cubiertaCompleta === false && propParcial.unidadesPropuestas === 3 && propParcial.unidadesFaltantes === 2, `Con solo 3 unidades reales disponibles para pedir 5, queda parcialmente cubierta (propuso ${propParcial.unidadesPropuestas}, faltan ${propParcial.unidadesFaltantes})`);
  assert(propParcial.explicacion.some(t => t.includes('sin cubrir')), 'La explicación dice explícitamente que quedan unidades sin cubrir, no lo oculta');
  for (const id of [e1.id, e2.id]) await contactos.eliminarContacto(id);

  // ── 3. Proveedor SIN capacidad declarada (sin techo) ────────────────────
  const sinTecho = await altaConCapacidad('Proveedor Sin Techo', '+528190000086', null);
  const propSinTecho = await capacityAllocation.proponerDistribucion({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', unidadesSolicitadas: 3, candidatos: [sinTecho].map(candidato) });
  assert(propSinTecho.distribucion[0].sinTechoDeclarado === true, 'Un proveedor sin capacidad declarada se marca explícitamente "sin techo declarado"');
  assert(propSinTecho.distribucion[0].unidadesPropuestas === 1, 'Sin techo declarado, NUNCA se le asume más de 1 unidad por default (no se inventa disponibilidad)');
  assert(propSinTecho.cubiertaCompleta === false && propSinTecho.unidadesFaltantes === 2, 'El resto de la solicitud (2 unidades) queda como faltante real, no se finge cubierta');
  await contactos.eliminarContacto(sinTecho.id);

  // ── 4. Concentración excesiva — SÍ se evita cuando hay opciones ─────────
  const f1 = await altaConCapacidad('Proveedor Concentracion 1', '+528190000087', 10);
  const f2 = await altaConCapacidad('Proveedor Concentracion 2', '+528190000088', 10);
  const propConcentracion = await capacityAllocation.proponerDistribucion({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', unidadesSolicitadas: 4, candidatos: [f1, f2].map(candidato) });
  assert(propConcentracion.distribucion.every(fl => fl.unidadesPropuestas <= 2), 'Con 2 opciones viables de sobra, NINGÚN proveedor recibe más del 50% de la solicitud (tope de concentración respetado)');
  assert(propConcentracion.distribucion.length === 2 && propConcentracion.cubiertaCompleta, 'Se reparte entre los 2 en vez de cargarle todo a uno solo, y aun así se cubre completo');
  for (const id of [f1.id, f2.id]) await contactos.eliminarContacto(id);

  // ── 5. Concentración excesiva — SÍ se permite cuando es la ÚNICA opción ──
  const g1 = await altaConCapacidad('Proveedor Unica Opcion', '+528190000089', 10);
  const propUnico = await capacityAllocation.proponerDistribucion({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', unidadesSolicitadas: 4, candidatos: [g1].map(candidato) });
  assert(propUnico.cubiertaCompleta === true && propUnico.distribucion[0].unidadesPropuestas === 4, 'Cuando es el ÚNICO proveedor viable, SÍ se le piden las 4 unidades completas (mejor concentrado que sin cubrir)');
  assert(propUnico.distribucion[0].limiteConcentracionExcedido === true, 'Queda marcado explícitamente que se excedió el tope de concentración por necesidad, no en silencio');

  // ── 6. Confirmación real — incluye un fallo PARCIAL (uno sí, otro no) ───
  const h1 = await altaConCapacidad('Proveedor Confirma 1', '+528190000090', 2);
  const h2 = await altaConCapacidad('Proveedor Confirma 2', '+528190000091', 1);
  // A h2 se le agota la capacidad A PROPÓSITO antes de confirmar, para forzar un fallo parcial real.
  await capacityCommitmentManager.reservarCapacidad({ folio: 'TEST-ALLOC-PREVIO', proveedorTelefono: h2.telefono, fecha: undefined, unidades: 1, estadoInicial: 'confirmado' });
  const propConfirmar = await capacityAllocation.proponerDistribucion({ origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca', unidadesSolicitadas: 2, candidatos: [h1, h2].map(candidato) });
  const confirmacion = await capacityAllocation.confirmarDistribucion('TEST-ALLOC-FOLIO', propConfirmar.distribucion, { origen: ORIGEN, destino: DESTINO, tipoUnidad: 'caja seca' });
  assert(confirmacion.confirmados >= 1, 'Al confirmar, el/los proveedor(es) con capacidad real sí quedan confirmados');
  assert(confirmacion.resultados.every(r => typeof r.ok === 'boolean'), 'Cada resultado de confirmación reporta explícitamente si se logró o no, nunca lo oculta');
  const activosH1 = await capacityCommitmentManager.compromisosActivos(h1.telefono, undefined);
  assert(activosH1.some(c => c.folio === 'TEST-ALLOC-FOLIO'), 'El compromiso confirmado queda registrado bajo el folio real (trazabilidad)');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  for (const id of [h1.id, h2.id, g1.id]) { try { await contactos.eliminarContacto(id); } catch {} }
  await capacityCommitmentManager.liberarCapacidad({ folio: 'TEST-ALLOC-FOLIO', motivo: 'limpieza de prueba' });
  await capacityCommitmentManager.liberarCapacidad({ folio: 'TEST-ALLOC-PREVIO', motivo: 'limpieza de prueba' });
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error:', e);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  process.exit(1);
});
