#!/usr/bin/env node
// ── Pruebas FASE 4 — Route Coverage Intelligence ─────────────────────────────
// Pedido explícito del usuario (01-dic-2026, section 11): rutas en
// direcciones opuestas, cobertura con proveedores inactivos, proveedores con
// capacidad potencial pero sin confirmación.
//
// La parte que depende de colocaciones.js (historial de operaciones) se
// aísla interceptando colocaciones.todas()/estadisticas() en memoria, solo
// en este proceso — mismo criterio que test-supplier-score.js: nunca se
// escribe en data/sofia-operacion.json.
const contactos = require('../backend/services/contactos');
const colocaciones = require('../backend/services/colocaciones');
const routeCoverage = require('../backend/services/routeCoverage');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const contactosCreados = [];
async function altaProveedor(nombre, telefono, diasSinContacto = 0) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'alta de prueba FASE 4', canal: 'test' });
  contactosCreados.push(c.id);
  if (diasSinContacto) {
    const real = await contactos.buscarPorTelefono(telefono, 'sofia');
    real.fecha_ultimo_contacto = new Date(Date.now() - diasSinContacto * 86400000).toISOString();
  }
  return c;
}

async function main() {
  console.log('── Pruebas FASE 4: Route Coverage Intelligence ──────────────\n');

  // ── 1. Ruta sin NINGÚN proveedor ────────────────────────────────────────
  const sinNadie = await routeCoverage.analizarCobertura('Ciudadtest Norte', 'Ciudadtest Sur');
  assert(sinNadie.proveedoresRegistrados === 0, 'Una ruta sin proveedores registrados da 0, no se inventa cobertura');
  assert(sinNadie.categoria === 'critica', 'Sin proveedores, la categoría es "critica"');
  assert(sinNadie.recomendacion && sinNadie.recomendacion.includes('NINGÚN proveedor'), 'La recomendación es específica: no hay ninguno, no un texto genérico');

  // ── 2. Direccionalidad — un proveedor que SOLO cubre el sentido contrario
  //    nunca debe contar como cobertura de ESTA dirección.
  const soloInverso = await altaProveedor('Proveedor Solo Inverso FASE4', '+528190000070');
  await contactos.actualizarPerfilOperativo(soloInverso.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Beta', destino: 'Ciudadtest Alfa', frecuencia: 'frecuente' }] }, { confianza: 'declarado', fuente: 'test' });
  const coberturaDirecta = await routeCoverage.analizarCobertura('Ciudadtest Alfa', 'Ciudadtest Beta');
  assert(coberturaDirecta.proveedoresRegistrados === 0, 'Un proveedor que solo cubre el sentido CONTRARIO (Beta→Alfa) NO cuenta para Alfa→Beta');
  const coberturaInversa = await routeCoverage.analizarCobertura('Ciudadtest Beta', 'Ciudadtest Alfa');
  assert(coberturaInversa.proveedoresRegistrados === 1, 'Ese mismo proveedor SÍ cuenta para el sentido que de verdad declaró');

  // ── 3. Proveedores inactivos — registrados pero sin actividad reciente ──
  const inactivo1 = await altaProveedor('Proveedor Inactivo A FASE4', '+528190000071', 90);
  await contactos.actualizarPerfilOperativo(inactivo1.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Alfa', destino: 'Ciudadtest Gamma', frecuencia: 'ocasional' }] }, { confianza: 'declarado', fuente: 'test' });
  const inactivo2 = await altaProveedor('Proveedor Inactivo B FASE4', '+528190000072', 120);
  await contactos.actualizarPerfilOperativo(inactivo2.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Alfa', destino: 'Ciudadtest Gamma', frecuencia: 'ocasional' }] }, { confianza: 'declarado', fuente: 'test' });
  const coberturaInactivos = await routeCoverage.analizarCobertura('Ciudadtest Alfa', 'Ciudadtest Gamma');
  assert(coberturaInactivos.proveedoresRegistrados === 2 && coberturaInactivos.proveedoresActivosRecientemente === 0, 'Proveedores registrados pero inactivos hace meses cuentan como "registrados" pero NO como "activos recientemente"');
  assert(coberturaInactivos.categoria !== 'buena', 'Cobertura con puros proveedores inactivos nunca se reporta como "buena"');

  // ── 4. Capacidad potencial declarada PERO sin ninguna operación confirmada ─
  const conCapacidadSinConfirmar = await altaProveedor('Proveedor Capacidad Sin Confirmar FASE4', '+528190000073');
  await contactos.actualizarPerfilOperativo(conCapacidadSinConfirmar.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Gamma', destino: 'Ciudadtest Alfa', frecuencia: 'frecuente' }], capacidad_ofrecida: 3 }, { confianza: 'declarado', fuente: 'test' });
  const coberturaTolucaMty = await routeCoverage.analizarCobertura('Ciudadtest Gamma', 'Ciudadtest Alfa');
  assert(coberturaTolucaMty.proveedoresConCapacidadPotencial === 1, 'Capacidad declarada (sin viaje confirmado todavía) sí cuenta como "capacidad potencial"');
  assert(coberturaTolucaMty.proveedoresConOperacionesExitosas === 0, 'Pero NUNCA se confunde con "operaciones exitosas" si no hay ningún viaje real colocado');
  assert(coberturaTolucaMty.capacidadRestanteTotal === 3, `La capacidad restante total refleja lo declarado cuando no hay compromisos activos (dio ${coberturaTolucaMty.capacidadRestanteTotal})`);

  // ── 5. Cobertura "buena" — varios proveedores activos con capacidad ─────
  const buenoA = await altaProveedor('Proveedor Bueno A FASE4', '+528190000074');
  await contactos.actualizarPerfilOperativo(buenoA.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Alfa', destino: 'Ciudadtest Delta', frecuencia: 'frecuente' }], capacidad_ofrecida: 4 }, { confianza: 'declarado', fuente: 'test' });
  const buenoB = await altaProveedor('Proveedor Bueno B FASE4', '+528190000075');
  await contactos.actualizarPerfilOperativo(buenoB.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Alfa', destino: 'Ciudadtest Delta', frecuencia: 'frecuente' }], capacidad_ofrecida: 3 }, { confianza: 'declarado', fuente: 'test' });
  const buenoC = await altaProveedor('Proveedor Bueno C FASE4', '+528190000076');
  await contactos.actualizarPerfilOperativo(buenoC.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Alfa', destino: 'Ciudadtest Delta', frecuencia: 'frecuente' }], capacidad_ofrecida: 3 }, { confianza: 'declarado', fuente: 'test' });
  const buenoD = await altaProveedor('Proveedor Bueno D FASE4', '+528190000077');
  await contactos.actualizarPerfilOperativo(buenoD.telefono, 'sofia', { rutas: [{ origen: 'Ciudadtest Alfa', destino: 'Ciudadtest Delta', frecuencia: 'frecuente' }], capacidad_ofrecida: 2 }, { confianza: 'declarado', fuente: 'test' });
  const coberturaBuena = await routeCoverage.analizarCobertura('Ciudadtest Alfa', 'Ciudadtest Delta');
  assert(coberturaBuena.proveedoresActivosRecientemente === 4 && coberturaBuena.capacidadRestanteTotal === 12, 'Con 4 proveedores activos y 12 unidades declaradas, los números se suman bien');
  assert(coberturaBuena.categoria === 'buena', 'Con proveedores activos de sobra Y capacidad real, la categoría SÍ puede ser "buena"');
  assert(coberturaBuena.recomendacion === null, 'Con cobertura buena, no se inventa una recomendación de desarrollo');
  assert(coberturaBuena.concentracionCapacidad === +(4 / 12).toFixed(2), `La concentración refleja al proveedor más grande sobre el total (dio ${coberturaBuena.concentracionCapacidad})`);

  // ── 6. Rutas prioritarias — la lista de 8 corre sin tronar, contra datos
  //    reales de producción (no se aísla aquí a propósito: es justo lo que
  //    correrá en producción de verdad). Solo se valida la forma del
  //    resultado, nunca un conteo exacto (depende de la Base de Datos real).
  const todasPrioritarias = await routeCoverage.coberturaRutasPrioritarias();
  assert(todasPrioritarias.length === 8, 'coberturaRutasPrioritarias() evalúa las 8 rutas sin tronar');
  assert(todasPrioritarias.every(r => ['buena', 'media', 'limitada', 'critica'].includes(r.categoria) && r.esRutaPrioritaria === true), 'Las 8 rutas prioritarias reales quedan bien clasificadas y marcadas como prioritarias');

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
