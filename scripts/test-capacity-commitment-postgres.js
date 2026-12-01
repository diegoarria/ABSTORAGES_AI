#!/usr/bin/env node
// ── Pruebas de integración FASE 3 — Capacity Commitment Manager (Postgres) ──
// Pedido explícito del usuario (01-dic-2026, section 6): dos folios
// solicitando las mismas unidades, reserva simultánea del mismo proveedor,
// expiración y liberación de reservas, proveedor que cancela, capacidad
// semanal agotada, y reinicio del proceso durante una reserva.
//
// Requiere una base de desarrollo LOCAL (nunca producción) — se detiene si
// DATABASE_URL no apunta a 127.0.0.1/localhost, mismo candado que
// test-perfil-proveedor-postgres.js de Fase 1.
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL = process.env.DATABASE_URL;
if (!URL) { console.error('Falta DATABASE_URL — no se corre nada.'); process.exit(1); }
if (!/127\.0\.0\.1|localhost/.test(URL)) { console.error('DATABASE_URL no parece una base LOCAL de desarrollo — me detengo para no arriesgar producción.'); process.exit(1); }

const db = require('../backend/db/db');
const contactos = require('../backend/services/contactos');
const capacityCommitmentManager = require('../backend/services/capacityCommitmentManager');

const TEL = '+528190000030';
let fallas = [];
let idContacto = null;
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

function enProcesoNuevo(codigo) {
  const tmp = path.join(os.tmpdir(), `fase3-cc-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(tmp, codigo);
  try {
    const out = execFileSync('node', [tmp], { cwd: path.join(__dirname, '..'), env: process.env, encoding: 'utf8' });
    return out.trim().split('\n').filter(l => l.trim().startsWith('{')).pop();
  } finally { fs.unlinkSync(tmp); }
}

async function main() {
  console.log('── Pruebas de integración FASE 3 — Capacity Commitment Manager ─\n');

  const alta = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Capacidad FASE3', telefono: TEL, resumen_interaccion: 'alta de prueba', canal: 'test' });
  idContacto = alta.id;
  await contactos.actualizarPerfilOperativo(TEL, 'sofia', { capacidad_ofrecida: 2 }, { confianza: 'declarado', fuente: 'test' });
  const fecha = '2026-12-07'; // lunes de una semana de prueba

  // ── 0. Dedup (auditoría de cierre, 01-dic-2026): el MISMO folio+proveedor
  //    re-confirmando varias veces (oferta repetida en el chat) NUNCA debe
  //    inflar su propio consumo de capacidad.
  const argsRepetido = { folio: 'TEST-DEDUP', proveedorTelefono: TEL, fecha, unidades: 1, estadoInicial: 'reservado' };
  const [rDedup1, rDedup2, rDedup3] = await Promise.all([
    capacityCommitmentManager.reservarCapacidad(argsRepetido),
    capacityCommitmentManager.reservarCapacidad(argsRepetido),
    capacityCommitmentManager.reservarCapacidad(argsRepetido),
  ]);
  assert([rDedup1, rDedup2, rDedup3].every(r => r.ok), 'Re-confirmar la misma oferta varias veces para el mismo folio nunca falla por "capacidad agotada contra sí mismo"');
  const activosDedup = (await capacityCommitmentManager.compromisosActivos(TEL, fecha)).filter(c => c.folio === 'TEST-DEDUP');
  assert(activosDedup.length === 1, `3 confirmaciones repetidas del mismo folio+proveedor crean UNA sola fila, no 3 (dio ${activosDedup.length})`);
  await capacityCommitmentManager.liberarCapacidad({ folio: 'TEST-DEDUP', motivo: 'limpieza de prueba' });

  // ── 1 y 2. Dos folios compitiendo por la MISMA capacidad, en paralelo ─────
  // Capacidad declarada = 2. Tres folios piden 1 unidad cada uno, al mismo
  // tiempo — exactamente 2 deben caber, 1 debe rechazarse.
  const [rA, rB, rC] = await Promise.all([
    capacityCommitmentManager.reservarCapacidad({ folio: 'TEST-CAP-A', proveedorTelefono: TEL, fecha, unidades: 1, estadoInicial: 'confirmado' }),
    capacityCommitmentManager.reservarCapacidad({ folio: 'TEST-CAP-B', proveedorTelefono: TEL, fecha, unidades: 1, estadoInicial: 'confirmado' }),
    capacityCommitmentManager.reservarCapacidad({ folio: 'TEST-CAP-C', proveedorTelefono: TEL, fecha, unidades: 1, estadoInicial: 'confirmado' }),
  ]);
  const exitosos = [rA, rB, rC].filter(r => r.ok).length;
  assert(exitosos === 2, `Con capacidad=2 y 3 folios compitiendo en paralelo, exactamente 2 consiguen reservar (dio ${exitosos})`);
  assert([rA, rB, rC].some(r => !r.ok && r.motivo === 'capacidad_agotada'), 'El tercero que no cupo se rechaza con motivo "capacidad_agotada", no se pierde en silencio ni se sobreasigna');
  const restanteTrasLlenar = await capacityCommitmentManager.capacidadRestante(TEL, fecha);
  assert(restanteTrasLlenar === 0, `La capacidad restante queda en 0 tras llenarse (dio ${restanteTrasLlenar})`);

  // Limpieza de estos 3 antes de seguir con el resto de las pruebas
  await capacityCommitmentManager.liberarCapacidad({ proveedorTelefono: TEL, motivo: 'limpieza de prueba' });

  // ── 3. Expiración y liberación de reservas (TTL real, vía db.js directo) ──
  const resExpira = await db.reservarCompromisoCapacidad({ folio: 'TEST-CAP-EXPIRA', proveedorTelefono: TEL, semana: capacityCommitmentManager.semanaISO(fecha), fecha, unidades: 1, estadoInicial: 'reservado', ttlMinutos: 0 });
  assert(resExpira.ok, 'Se crea una reserva provisional con TTL ya vencido (0 min) para la prueba');
  await new Promise(r => setTimeout(r, 1100));
  const vencidos = await capacityCommitmentManager.tickExpiracion();
  assert(vencidos.some(v => v.folio === 'TEST-CAP-EXPIRA'), 'tickExpiracion() detecta y vence la reserva provisional pasado su TTL');
  const activosTrasVencer = await capacityCommitmentManager.compromisosActivos(TEL, fecha);
  assert(!activosTrasVencer.some(c => c.folio === 'TEST-CAP-EXPIRA'), 'Una reserva vencida deja de contar como capacidad activa — se liberó sola');

  // ── 4. Proveedor que cancela (compromiso ya CONFIRMADO) ───────────────────
  const resConfirmado = await capacityCommitmentManager.reservarCapacidad({ folio: 'TEST-CAP-CANCELA', proveedorTelefono: TEL, fecha, unidades: 1, estadoInicial: 'confirmado' });
  assert(resConfirmado.ok, '(setup) se confirma una unidad para poder cancelarla después');
  const cancelados = await capacityCommitmentManager.liberarCapacidad({ folio: 'TEST-CAP-CANCELA', proveedorTelefono: TEL, motivo: 'el proveedor avisó que ya no puede', estadoNuevo: 'cancelado' });
  assert(cancelados.length === 1 && (cancelados[0].estado === 'cancelado'), 'Un compromiso CONFIRMADO también se puede cancelar explícitamente (proveedor que cancela)');
  const activosTrasCancelar = await capacityCommitmentManager.compromisosActivos(TEL, fecha);
  assert(!activosTrasCancelar.some(c => c.folio === 'TEST-CAP-CANCELA'), 'Tras cancelar, esa capacidad vuelve a estar libre para otros folios');

  // ── 5. Reinicio del proceso durante una reserva ───────────────────────────
  // Un proceso Node reserva y confirma; OTRO proceso Node, totalmente nuevo
  // (pool de conexión nuevo, sin memoria compartida), debe ver el mismo
  // compromiso — igual criterio que la prueba de persistencia de Fase 1.
  const scriptReservar = `
    const ccm = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/capacityCommitmentManager'))});
    ccm.reservarCapacidad({ folio: 'TEST-CAP-REINICIO', proveedorTelefono: '${TEL}', fecha: '${fecha}', unidades: 1, estadoInicial: 'confirmado' })
      .then(r => console.log(JSON.stringify({ ok: r.ok })));
  `;
  const salida1 = enProcesoNuevo(scriptReservar);
  assert(JSON.parse(salida1).ok === true, 'Un proceso Node reserva y confirma capacidad para un folio');

  const scriptLeer = `
    const ccm = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/capacityCommitmentManager'))});
    ccm.compromisosActivos('${TEL}', '${fecha}').then(activos => console.log(JSON.stringify({ tieneReinicio: activos.some(a => a.folio === 'TEST-CAP-REINICIO') })));
  `;
  const salida2 = enProcesoNuevo(scriptLeer);
  assert(JSON.parse(salida2).tieneReinicio === true, 'Un proceso Node COMPLETAMENTE NUEVO (simula reinicio) ve el compromiso que el proceso anterior creó — no se pierde con el reinicio');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);

  // Limpieza total
  await db.query('DELETE FROM compromisos_capacidad WHERE proveedor_telefono = $1', [TEL]);
  await contactos.eliminarContacto(idContacto);
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error corriendo las pruebas:', e);
  try { await db.query('DELETE FROM compromisos_capacidad WHERE proveedor_telefono = $1', [TEL]); } catch {}
  if (idContacto) { try { await contactos.eliminarContacto(idContacto); } catch {} }
  process.exit(1);
});
