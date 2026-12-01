#!/usr/bin/env node
// ── Prueba de integración operativa — Fase 4.5 (01-dic-2026) ────────────────
// Demuestra, de punta a punta, exactamente lo que pidió el usuario:
//  1) Un requerimiento REAL (texto tal como sale del TMS) con varias
//     unidades, pasando por requerimiento.parsear() → rutasProveedor.filtrarPorRuta()
//     (el MISMO filtro que usa server-lite.js en producción) →
//     capacityAllocation.proponerDistribucion() (Fase 4) — nunca reserva
//     nada por su cuenta — y luego capacityAllocation.confirmarPropuestaGuardada()
//     reutilizando el lock transaccional de Fase 3.
//  2) Una consulta de cobertura de ruta (routeCoverage.js, Fase 4) con datos
//     reales de los mismos proveedores.
//
// server-lite.js es el entrypoint completo (no se puede hacer require() de
// él sin levantar todo el servidor) — por eso esta prueba reproduce el
// flujo llamando a los MISMOS módulos que server-lite.js usa
// (requerimiento.js, rutasProveedor.js, capacityAllocation.js,
// routeCoverage.js), en el mismo orden. La regex de la señal
// CONSULTA_COBERTURA se prueba aparte, de forma aislada (ver abajo).
const contactos = require('../backend/services/contactos');
const requerimiento = require('../backend/services/requerimiento');
const rutasProveedor = require('../backend/services/rutasProveedor');
const capacityAllocation = require('../backend/services/capacityAllocation');
const routeCoverage = require('../backend/services/routeCoverage');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const ORIGEN = 'Ciudadtest Integ Alfa', DESTINO = 'Ciudadtest Integ Beta';
const contactosCreados = [];
async function altaConCapacidad(nombre, telefono, capacidad) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'alta de prueba integración Fase 4.5', canal: 'test' });
  contactosCreados.push(c.id);
  await contactos.actualizarCampoProveedor?.(c.id, 'rutas', `${ORIGEN} - ${DESTINO}`); // texto legado, para que rutasProveedor.filtrarPorRuta lo encuentre igual que en producción
  await contactos.actualizarRutas(c.id, `${ORIGEN} - ${DESTINO}`);
  await contactos.actualizarPerfilOperativo(telefono, 'sofia', { rutas: [{ origen: ORIGEN, destino: DESTINO, frecuencia: 'frecuente' }], capacidad_ofrecida: capacidad }, { confianza: 'declarado', fuente: 'test' });
  return c;
}

async function main() {
  console.log('── Prueba de integración operativa Fase 4.5 ─────────────────\n');

  // ── 1. Un requerimiento REAL con 10 unidades, formato exacto del TMS ────
  // La cita de carga se pone HOY a propósito (auditoría final, 01-dic-2026):
  // routeCoverage.js ahora consulta explícitamente la capacidad de LA SEMANA
  // ACTUAL (corrección de esta misma auditoría) — un folio con fecha de
  // entrega en una semana futura correctamente NO consume la capacidad que
  // "cobertura" muestra para hoy; para demostrar que Fase 3 y Fase 4 SÍ
  // comparten el mismo dato real, la fecha debe caer en la semana de hoy.
  // El TMS usa MM/DD/YYYY (confirmado por el comentario y el ejemplo de
  // requerimiento.js: "09/29/2026" — 29 solo puede ser día, no mes) — NO es
  // la convención mexicana DD/MM/YYYY. Se arma así a propósito.
  const partes = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date());
  const obj = Object.fromEntries(partes.map(p => [p.type, p.value]));
  const hoyMMDDYYYY = `${obj.month}/${obj.day}/${obj.year}`;
  const textoTMS = [
    'FOLIO:OP-ABS-26-9001',
    'Cliente: CLIENTE PRUEBA INTEGRACION',
    `DE :${ORIGEN.toUpperCase()} A :${DESTINO.toUpperCase()}`,
    'Tipo de Tractor :Caja 53',
    'Unidades: 9',
    `Cita de carga: ${hoyMMDDYYYY} 08:00:00`,
  ].join('\n');
  const rq = requerimiento.parsear(textoTMS);
  assert(rq && rq.unidadesSolicitadas === 9, `El parser real del TMS reconoce "Unidades: 9" (dio ${rq?.unidadesSolicitadas})`);

  // ── 2. Proveedores con capacidad declarada 4+3+2 = 9 (exacto) ──────────
  const a = await altaConCapacidad('Proveedor Integ A', '+528190000300', 4);
  const b = await altaConCapacidad('Proveedor Integ B', '+528190000301', 3);
  const c = await altaConCapacidad('Proveedor Integ C', '+528190000302', 2);
  const sinRuta = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Sin Esta Ruta', telefono: '+528190000303', resumen_interaccion: 'test', canal: 'test' });
  contactosCreados.push(sinRuta.id);

  // ── 3. El MISMO filtro de ruta que usa server-lite.js en producción ─────
  const todosLosProveedores = await contactos.listarPorAgente('sofia', { tipo: 'proveedor' });
  const candidatosCrudos = todosLosProveedores.filter(x => x.telefono).map(x => ({ id: x.id, nombre: x.nombre_completo, telefono: x.telefono, rutas: x.rutas || '', unidades: x.unidades || '' }));
  const { elegidos, omitidos } = rutasProveedor.filtrarPorRuta(candidatosCrudos, rq.origen, rq.destino, rq.tipo_unidad);
  const elegidosDePrueba = elegidos.filter(e => [a.telefono, b.telefono, c.telefono, sinRuta.telefono].includes(e.telefono));
  assert(elegidosDePrueba.some(e => e.telefono === a.telefono) && elegidosDePrueba.some(e => e.telefono === b.telefono) && elegidosDePrueba.some(e => e.telefono === c.telefono), 'El filtro de ruta real (rutasProveedor.filtrarPorRuta) SÍ encuentra a los 3 proveedores con la ruta declarada');
  assert(!elegidosDePrueba.some(e => e.telefono === sinRuta.telefono), 'El proveedor SIN esa ruta queda correctamente excluido por el mismo filtro que usa producción');

  // ── 3.5. Cobertura ANTES de confirmar nada — capacidad todavía libre ───
  const coberturaAntes = await routeCoverage.analizarCobertura(ORIGEN, DESTINO);
  assert(coberturaAntes.capacidadRestanteTotal === 9, `Antes de confirmar nada, la cobertura ve la capacidad completa libre (4+3+2=9, dio ${coberturaAntes.capacidadRestanteTotal})`);
  assert(['buena', 'media'].includes(coberturaAntes.categoria), `Con capacidad libre y 3 proveedores activos, la cobertura NO sale "crítica" (dio "${coberturaAntes.categoria}")`);

  // ── 4. Propuesta de distribución REAL (Fase 4) — nunca reserva nada ─────
  const propuesta = await capacityAllocation.proponerDistribucion({
    origen: rq.origen, destino: rq.destino, tipoUnidad: rq.tipo_unidad, fecha: requerimiento.cuando(rq.carga),
    folio: rq.folio, unidadesSolicitadas: rq.unidadesSolicitadas, candidatos: elegidos,
  });
  assert(propuesta.cubiertaCompleta === true && propuesta.unidadesPropuestas === 9, `La solicitud real de 9 unidades (parseada del texto del TMS) genera una propuesta que cubre exactamente 9 entre los proveedores reales (dio ${propuesta.unidadesPropuestas})`);
  assert(propuesta.distribucion.length === 3, 'La propuesta reparte entre los 3 proveedores reales encontrados por el filtro de ruta, ninguno inventado');
  console.log('   Propuesta real generada:');
  propuesta.distribucion.forEach(f => console.log(`     - ${f.nombre}: ${f.unidadesPropuestas} unidad(es)`));

  // ── 5. La propuesta quedó GUARDADA por folio — nada se reservó todavía ──
  const guardada = capacityAllocation.obtenerPropuesta(rq.folio);
  assert(guardada && guardada.confirmada === false, 'La propuesta queda guardada por folio y marcada como NO confirmada — esperando aprobación humana');

  // ── 6. Confirmación REAL (reutiliza el lock transaccional de Fase 3) ────
  const confirmacion = await capacityAllocation.confirmarPropuestaGuardada(rq.folio);
  assert(confirmacion.ok === true && confirmacion.unidadesConfirmadas === 9, `Al confirmar, las 9 unidades quedan reservadas de verdad vía capacityCommitmentManager (dio ${confirmacion.unidadesConfirmadas})`);
  const otraVez = await capacityAllocation.confirmarPropuestaGuardada(rq.folio);
  assert(otraVez.motivo === 'ya_confirmada', 'No se puede confirmar la misma propuesta dos veces (evita doble reserva real)');

  // ── 7. Consulta de cobertura REAL DESPUÉS de confirmar — demuestra que
  //    Fase 3 (capacidad comprometida) y Fase 4 (cobertura) SÍ se integran:
  //    la misma ruta que acababa de verse "buena" ahora refleja que su
  //    capacidad real ya está 100% comprometida con este folio.
  const coberturaDespues = await routeCoverage.analizarCobertura(ORIGEN, DESTINO);
  assert(coberturaDespues.proveedoresRegistrados >= 3, `La consulta de cobertura ve a los mismos 3 proveedores reales de la ruta (dio ${coberturaDespues.proveedoresRegistrados})`);
  assert(coberturaDespues.capacidadRestanteTotal === 0, `Tras confirmar las 9 unidades, la cobertura refleja 0 de capacidad restante — Fase 3 y Fase 4 SÍ comparten el mismo dato real, no dos números distintos (dio ${coberturaDespues.capacidadRestanteTotal})`);
  console.log(`   Cobertura ANTES de confirmar: ${coberturaAntes.categoria} (${coberturaAntes.capacidadRestanteTotal} unidad(es) libres) → DESPUÉS de confirmar: ${coberturaDespues.categoria} (${coberturaDespues.capacidadRestanteTotal} unidad(es) libres)`);

  // ── 8. Regex de la señal CONSULTA_COBERTURA — aislada (server-lite.js no
  //    se puede requerir sin levantar el servidor completo; se reproduce el
  //    patrón EXACTO usado ahí, documentado para mantenerlo en sync) ───────
  const RE_DETECCION = /CONSULTA_COBERTURA\s*:\s*(\{[^\n]*\})/i; // debe ser IDÉNTICA a la de server-lite.js
  const RE_LIMPIEZA = /CONSULTA_COBERTURA:\s*\{[\s\S]*?\}/gi;    // debe ser IDÉNTICA a la de limpiarControlParaCliente
  const msgConRuta = 'Déjame checar esa ruta...\nCONSULTA_COBERTURA: {"origen":"Monterrey","destino":"Guadalajara"}';
  const msgGeneral = 'Claro, reviso.\nCONSULTA_COBERTURA: {}';
  const m1 = msgConRuta.match(RE_DETECCION);
  assert(!!m1 && JSON.parse(m1[1]).origen === 'Monterrey', 'La señal con origen/destino se detecta y parsea correctamente');
  const m2 = msgGeneral.match(RE_DETECCION);
  assert(!!m2 && Object.keys(JSON.parse(m2[1])).length === 0, 'La señal general (objeto vacío, "qué rutas necesitan desarrollo") también se detecta');
  assert(msgConRuta.replace(RE_LIMPIEZA, '').trim() === 'Déjame checar esa ruta...', 'La limpieza para el proveedor/equipo quita la señal completa, sin dejar JSON suelto');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  for (const id of [...contactosCreados]) { try { await contactos.eliminarContacto(id); } catch {} }
  const ccm = require('../backend/services/capacityCommitmentManager');
  await ccm.liberarCapacidad({ folio: rq.folio, motivo: 'limpieza de prueba' });
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error:', e);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  process.exit(1);
});
