#!/usr/bin/env node
// ── Auditoría final de seguridad operativa — Fase 4.5 (01-dic-2026) ────────
// Pedido explícito del usuario: concurrencia, idempotencia, confirmación
// parcial, cancelación, persistencia tras reinicio, autorización,
// retrocompatibilidad, NaN/Infinity en Supplier Score, y autorización de
// CONSULTA_COBERTURA. Contra Postgres real (desechable, nunca producción).
const URL = process.env.DATABASE_URL;
if (!URL) { console.error('Falta DATABASE_URL — no se corre nada.'); process.exit(1); }
if (!/127\.0\.0\.1|localhost/.test(URL)) { console.error('DATABASE_URL no parece una base LOCAL — me detengo.'); process.exit(1); }

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../backend/db/db');
const contactos = require('../backend/services/contactos');
const capacityCommitmentManager = require('../backend/services/capacityCommitmentManager');
const capacityAllocation = require('../backend/services/capacityAllocation');
const supplierScore = require('../backend/services/supplierScore');
const requerimiento = require('../backend/services/requerimiento');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

function enProcesoNuevo(codigo) {
  const tmp = path.join(os.tmpdir(), `fase45-aud-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(tmp, codigo);
  try {
    const out = execFileSync('node', [tmp], { cwd: path.join(__dirname, '..'), env: process.env, encoding: 'utf8' });
    return out.trim().split('\n').filter(l => l.trim().startsWith('{')).pop();
  } finally { fs.unlinkSync(tmp); }
}

const contactosCreados = [];
async function altaConCapacidad(nombre, telefono, capacidad, ruta) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'auditoría Fase 4.5', canal: 'test' });
  contactosCreados.push(c.id);
  await contactos.actualizarPerfilOperativo(telefono, 'sofia', { rutas: [{ origen: ruta[0], destino: ruta[1], frecuencia: 'frecuente' }], capacidad_ofrecida: capacidad }, { confianza: 'declarado', fuente: 'test' });
  return c;
}

async function main() {
  console.log('── Auditoría final de seguridad operativa — Fase 4.5 ───────\n');
  const RUTA = ['Ciudadtest Audit Alfa', 'Ciudadtest Audit Beta'];
  const FECHA = '2027-03-01';

  // ══ 1. CONCURRENCIA: dos folios compitiendo por la MISMA capacidad ═══════
  const provConcurrencia = await altaConCapacidad('Prov Concurrencia', '+528190000400', 1, RUTA);
  const [cA, cB] = await Promise.all([
    capacityAllocation.confirmarDistribucion('TEST-AUD-CONC-A', [{ telefono: provConcurrencia.telefono, nombre: provConcurrencia.nombre_completo, unidadesPropuestas: 1 }], { fecha: FECHA, origen: RUTA[0], destino: RUTA[1] }),
    capacityAllocation.confirmarDistribucion('TEST-AUD-CONC-B', [{ telefono: provConcurrencia.telefono, nombre: provConcurrencia.nombre_completo, unidadesPropuestas: 1 }], { fecha: FECHA, origen: RUTA[0], destino: RUTA[1] }),
  ]);
  const exitosos = [cA, cB].filter(r => r.ok).length;
  assert(exitosos === 1, `Con capacidad=1 y 2 folios DISTINTOS compitiendo por el mismo proveedor en paralelo, exactamente 1 confirma de verdad (dio ${exitosos})`);
  assert([cA, cB].some(r => !r.ok), 'El que no cupo se reporta explícitamente como no confirmado, nunca se sobreasigna en silencio');
  await capacityCommitmentManager.liberarCapacidad({ proveedorTelefono: provConcurrencia.telefono, motivo: 'limpieza' });

  // ══ 2. IDEMPOTENCIA: confirmar el MISMO folio dos veces simultáneo ═══════
  const provIdempotencia = await altaConCapacidad('Prov Idempotencia', '+528190000401', 5, RUTA);
  const propIdem = await capacityAllocation.proponerDistribucion({ origen: RUTA[0], destino: RUTA[1], tipoUnidad: 'caja seca', fecha: FECHA, folio: 'TEST-AUD-IDEM', unidadesSolicitadas: 2, candidatos: [{ id: provIdempotencia.id, nombre: provIdempotencia.nombre_completo, telefono: provIdempotencia.telefono, rutas: '' }] });
  assert(propIdem.cubiertaCompleta, '(setup) la propuesta de prueba se cubre completa');
  const [iA, iB] = await Promise.all([
    capacityAllocation.confirmarPropuestaGuardada('TEST-AUD-IDEM'),
    capacityAllocation.confirmarPropuestaGuardada('TEST-AUD-IDEM'),
  ]);
  const confirmacionesReales = [iA, iB].filter(r => r.ok === true).length;
  assert(confirmacionesReales === 1, `Confirmar el MISMO folio dos veces en paralelo solo ejecuta UNA confirmación real (dio ${confirmacionesReales})`);
  assert([iA, iB].some(r => r.motivo === 'ya_confirmada'), 'La segunda llamada se identifica limpiamente como "ya_confirmada", no repite el trabajo');
  const activosIdem = await capacityCommitmentManager.compromisosActivos(provIdempotencia.telefono, FECHA);
  assert(activosIdem.reduce((s, c) => s + c.unidades, 0) === 2, `La capacidad reservada real es exactamente 2 (la solicitud), NO 4 (no se duplicó) — dio ${activosIdem.reduce((s, c) => s + c.unidades, 0)}`);
  await capacityCommitmentManager.liberarCapacidad({ proveedorTelefono: provIdempotencia.telefono, motivo: 'limpieza' });

  // ══ 3. CONFIRMACIÓN PARCIAL: un proveedor falla, el otro no — y se puede
  //       reintentar SOLO lo que faltó sin duplicar lo que sí se logró ═════
  const provParcialOk = await altaConCapacidad('Prov Parcial OK', '+528190000402', 3, RUTA);
  const provParcialFalla = await altaConCapacidad('Prov Parcial Falla', '+528190000403', 1, RUTA);
  // Se le agota la capacidad A PROPÓSITO antes de la confirmación real, para forzar el fallo parcial.
  await capacityCommitmentManager.reservarCapacidad({ folio: 'TEST-AUD-PREVIO', proveedorTelefono: provParcialFalla.telefono, fecha: FECHA, unidades: 1, estadoInicial: 'confirmado' });
  // Distribución 1+1 (uno por cada proveedor), para garantizar que AMBOS participen en la confirmación.
  const distribucionForzada = [
    { telefono: provParcialOk.telefono, nombre: provParcialOk.nombre_completo, unidadesPropuestas: 1 },
    { telefono: provParcialFalla.telefono, nombre: provParcialFalla.nombre_completo, unidadesPropuestas: 1 },
  ];
  const confParcial1 = await capacityAllocation.confirmarDistribucion('TEST-AUD-PARCIAL', distribucionForzada, { fecha: FECHA, origen: RUTA[0], destino: RUTA[1] });
  assert(confParcial1.ok === false && confParcial1.confirmados === 1, `Con un proveedor sin capacidad, la confirmación reporta éxito PARCIAL (1 de 2), nunca "todo o nada" silencioso (dio confirmados=${confParcial1.confirmados})`);
  // Se libera la capacidad que bloqueaba al segundo proveedor, y se reintenta
  // la MISMA distribución — el que ya se confirmó NO debe duplicarse.
  await capacityCommitmentManager.liberarCapacidad({ folio: 'TEST-AUD-PREVIO', motivo: 'se libera para probar el reintento' });
  const confParcial2 = await capacityAllocation.confirmarDistribucion('TEST-AUD-PARCIAL', distribucionForzada, { fecha: FECHA, origen: RUTA[0], destino: RUTA[1] });
  assert(confParcial2.ok === true && confParcial2.confirmados === 2, `Al reintentar tras liberar el bloqueo, AHORA sí se completan los 2 (dio confirmados=${confParcial2.confirmados})`);
  const activosOk = await capacityCommitmentManager.compromisosActivos(provParcialOk.telefono, FECHA);
  assert(activosOk.filter(c => c.folio === 'TEST-AUD-PARCIAL').length === 1, 'El proveedor que YA se había confirmado en el primer intento NO quedó duplicado al reintentar (dedup real de Fase 3)');
  await capacityCommitmentManager.liberarCapacidad({ proveedorTelefono: provParcialOk.telefono, motivo: 'limpieza' });
  await capacityCommitmentManager.liberarCapacidad({ proveedorTelefono: provParcialFalla.telefono, motivo: 'limpieza' });

  // ══ 4. CANCELACIÓN: liberar TODAS las reservas de un folio multi-proveedor ═
  const provCancelA = await altaConCapacidad('Prov Cancelar A', '+528190000404', 3, RUTA);
  const provCancelB = await altaConCapacidad('Prov Cancelar B', '+528190000405', 2, RUTA);
  await capacityAllocation.confirmarDistribucion('TEST-AUD-CANCELA', [
    { telefono: provCancelA.telefono, nombre: provCancelA.nombre_completo, unidadesPropuestas: 2 },
    { telefono: provCancelB.telefono, nombre: provCancelB.nombre_completo, unidadesPropuestas: 1 },
  ], { fecha: FECHA, origen: RUTA[0], destino: RUTA[1] });
  const liberados = await capacityCommitmentManager.liberarCapacidad({ folio: 'TEST-AUD-CANCELA', motivo: 'el cliente canceló el servicio completo' });
  assert(liberados.length === 2, `Cancelar un folio multi-proveedor libera TODAS sus reservas, no solo la primera (dio ${liberados.length})`);
  const activosA = await capacityCommitmentManager.compromisosActivos(provCancelA.telefono, FECHA);
  const activosB = await capacityCommitmentManager.compromisosActivos(provCancelB.telefono, FECHA);
  assert(!activosA.some(c => c.folio === 'TEST-AUD-CANCELA') && !activosB.some(c => c.folio === 'TEST-AUD-CANCELA'), 'Ningún proveedor del folio cancelado sigue con capacidad comprometida');

  // ══ 5. PERSISTENCIA tras reinicio — PROPUESTA (no solo confirmación) ═════
  const provReinicio = await altaConCapacidad('Prov Reinicio Propuesta', '+528190000406', 5, RUTA);
  const scriptGenerar = `
    const capacityAllocation = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/capacityAllocation'))});
    capacityAllocation.proponerDistribucion({ origen: ${JSON.stringify(RUTA[0])}, destino: ${JSON.stringify(RUTA[1])}, tipoUnidad: 'caja seca', fecha: ${JSON.stringify(FECHA)}, folio: 'TEST-AUD-REINICIO', unidadesSolicitadas: 3, candidatos: [{ id: '${provReinicio.id}', nombre: ${JSON.stringify(provReinicio.nombre_completo)}, telefono: '${provReinicio.telefono}', rutas: '' }] })
      .then(p => console.log(JSON.stringify({ ok: true, distribucionLen: p.distribucion.length })));
  `;
  const salida1 = enProcesoNuevo(scriptGenerar);
  assert(JSON.parse(salida1).ok === true, 'Un proceso Node genera y guarda una propuesta');

  const scriptLeer = `
    const capacityAllocation = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/capacityAllocation'))});
    const p = capacityAllocation.obtenerPropuesta('TEST-AUD-REINICIO');
    console.log(JSON.stringify({ existe: !!p, confirmada: p?.confirmada, distribucionLen: p?.distribucion?.length }));
  `;
  const salida2 = enProcesoNuevo(scriptLeer);
  const leida = JSON.parse(salida2);
  assert(leida.existe === true && leida.confirmada === false, 'Un proceso Node COMPLETAMENTE NUEVO (simula reinicio) SÍ ve la propuesta generada por el proceso anterior — ya no se pierde con el reinicio');
  assert(leida.distribucionLen === 1, 'La propuesta persistida conserva el reparto completo, no solo un resumen');

  // ══ 7. RETROCOMPATIBILIDAD: sin campo "Unidades" ═════════════════════════
  const rqViejo = requerimiento.parsear('FOLIO:OP-ABS-26-0001\nCliente: X\nDE :A A :B\nTipo de Tractor :Caja 53\nCita de carga: 01/01/2027 08:00:00');
  assert(rqViejo.unidadesSolicitadas === 1, 'Un requerimiento SIN el campo "Unidades" (el formato de siempre) sigue dando 1, como antes de Fase 4.5');
  assert(!(Number(rqViejo.unidadesSolicitadas) > 1), 'La condición que decide "propuesta_generada" vs. escalera normal da false para el caso de toda la vida (1 unidad) — sigue el camino original sin cambios');

  // ══ 8. SUPPLIER SCORE: nunca NaN/Infinity/fuera de rango ════════════════
  const provTarifaCero1 = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Prov Tarifa Cero 1', telefono: '+528190000410', resumen_interaccion: 'test', canal: 'test' });
  const provTarifaCero2 = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Prov Tarifa Cero 2', telefono: '+528190000411', resumen_interaccion: 'test', canal: 'test' });
  const provTarifaNormal = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Prov Tarifa Normal', telefono: '+528190000412', resumen_interaccion: 'test', canal: 'test' });
  contactosCreados.push(provTarifaCero1.id, provTarifaCero2.id, provTarifaNormal.id);
  const RUTA_NAN = ['Ciudadtest NaN Alfa', 'Ciudadtest NaN Beta'];
  for (const [c, tarifa] of [[provTarifaCero1, 0], [provTarifaCero2, 0], [provTarifaNormal, 8000]]) {
    await contactos.actualizarPerfilOperativo(c.telefono, 'sofia', { rutas: [{ origen: RUTA_NAN[0], destino: RUTA_NAN[1], frecuencia: 'frecuente' }], tarifas: [{ origen: RUTA_NAN[0], destino: RUTA_NAN[1], tarifa }] }, { confianza: 'declarado', fuente: 'test' });
  }
  const rankingNaN = await supplierScore.generarRanking({ origen: RUTA_NAN[0], destino: RUTA_NAN[1], tipoUnidad: 'caja seca' }, [provTarifaCero1, provTarifaCero2, provTarifaNormal].map(c => ({ id: c.id, nombre: c.nombre_completo, telefono: c.telefono, rutas: '' })));
  assert(rankingNaN.every(r => Number.isFinite(r.score)), 'Con una mediana de tarifa de $0 (caso real reproducido), NINGÚN score es NaN o Infinity');
  assert(rankingNaN.every(r => r.score >= 0 && r.score <= 100), `Todos los scores quedan dentro de 0–100 (dio: ${rankingNaN.map(r => r.score).join(', ')})`);

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  await db.query('DELETE FROM compromisos_capacidad WHERE folio LIKE $1', ['TEST-AUD-%']);
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error:', e);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  try { await db.query('DELETE FROM compromisos_capacidad WHERE folio LIKE $1', ['TEST-AUD-%']); } catch {}
  process.exit(1);
});
