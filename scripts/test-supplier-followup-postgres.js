#!/usr/bin/env node
// ── Pruebas de integración FASE 3 — Supplier Follow-up (Postgres real) ──────
// Pedido explícito del usuario (01-dic-2026, cierre de Fase 3): anti-
// duplicados, proveedores que responden, persistencia después de reiniciar,
// y ejecuciones simultáneas — contra una base de desarrollo LOCAL real
// (nunca producción), mismo candado que los demás scripts *-postgres.js.
//
// Simula que la plantilla ya está aprobada (KAPSO_TEMPLATE_SEGUIMIENTO_RELACION)
// — el caso "sin aprobar" ya tiene su propia prueba dedicada
// (test-plantilla-seguimiento-pendiente.js).
const URL = process.env.DATABASE_URL;
if (!URL) { console.error('Falta DATABASE_URL — no se corre nada.'); process.exit(1); }
if (!/127\.0\.0\.1|localhost/.test(URL)) { console.error('DATABASE_URL no parece una base LOCAL de desarrollo — me detengo para no arriesgar producción.'); process.exit(1); }
process.env.KAPSO_TEMPLATE_SEGUIMIENTO_RELACION = 'seguimiento_relacion_proveedor_test';

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../backend/db/db');
const contactos = require('../backend/services/contactos');
const whatsappProactivo = require('../backend/services/whatsappProactivo');
const supplierFollowUp = require('../backend/services/supplierFollowUp');

const TEL = '+528190000050';
let fallas = [];
let idContacto = null;
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

function enProcesoNuevo(codigo) {
  const tmp = path.join(os.tmpdir(), `fase3-fu-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(tmp, codigo);
  try {
    const out = execFileSync('node', [tmp], { cwd: path.join(__dirname, '..'), env: process.env, encoding: 'utf8' });
    return out.trim().split('\n').filter(l => l.trim().startsWith('{')).pop();
  } finally { fs.unlinkSync(tmp); }
}

async function main() {
  console.log('── Pruebas de integración FASE 3 — Supplier Follow-up (Postgres) ─\n');

  const alta = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Followup PG FASE3', telefono: TEL, resumen_interaccion: 'alta de prueba', canal: 'test' });
  idContacto = alta.id;
  await db.query('UPDATE contactos SET fecha_ultimo_contacto = $1 WHERE id = $2', [new Date(Date.now() - 45 * 86400000).toISOString(), idContacto]);
  await contactos.actualizarPerfilOperativo(TEL, 'sofia', { rutas: [{ origen: 'Monterrey', destino: 'Guadalajara', frecuencia: 'frecuente' }] }, { confianza: 'declarado', fuente: 'test' });

  // Stub de Kapso — nunca se manda un WhatsApp real.
  const original = whatsappProactivo.enviarPlantillaSinCandado;
  whatsappProactivo.enviarPlantillaSinCandado = async () => { await new Promise(r => setTimeout(r, 50)); return { status: 'ok' }; };

  // ── 1. Ejecuciones SIMULTÁNEAS para el MISMO proveedor ──────────────────
  // Dos llamadas a enviarSeguimiento() en paralelo para el mismo candidato —
  // solo UNA debe de verdad marcar/mandar, la otra debe perder la carrera.
  const candidato = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(TEL, 'sofia'));
  assert(candidato !== null, '(setup) el proveedor califica para seguimiento');
  const [rA, rB] = await Promise.all([
    supplierFollowUp.enviarSeguimiento(candidato),
    supplierFollowUp.enviarSeguimiento(candidato),
  ]);
  const enviados = [rA, rB].filter(r => r.enviado).length;
  assert(enviados === 1, `De dos ejecuciones simultáneas para el MISMO proveedor, exactamente UNA manda el seguimiento (dio ${enviados})`);
  assert([rA, rB].some(r => !r.enviado && r.motivo === 'ya_marcado_por_ejecucion_simultanea'), 'La que pierde la carrera se identifica explícitamente, no falla en silencio ni se duplica');

  // ── 2. Anti-duplicado normal (ya cubierto en archivo, se repite contra PG) ─
  const trasEnvio = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(TEL, 'sofia'));
  assert(trasEnvio === null, 'Justo después de un seguimiento real contra Postgres, el mismo proveedor deja de ser candidato (anti-duplicado persistido de verdad)');

  // ── 3. Proveedor que RESPONDE — se actualiza su fecha_ultimo_contacto de
  //    verdad en Postgres (como haría contactos.upsertContacto en producción)
  await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Followup PG FASE3', telefono: TEL, resumen_interaccion: 'el proveedor contestó', canal: 'whatsapp' });
  const trasResponder = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(TEL, 'sofia'));
  assert(trasResponder === null, 'Tras responder (fecha_ultimo_contacto actualizada en Postgres), ya no aparece como pendiente de seguimiento');

  whatsappProactivo.enviarPlantillaSinCandado = original;

  // ── 4. Persistencia tras REINICIO — un proceso Node marca el seguimiento,
  //    otro proceso Node completamente nuevo confirma que el anti-duplicado
  //    sigue vigente (no depende de memoria del proceso anterior).
  const alta2 = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Reinicio FASE3', telefono: '+528190000051', resumen_interaccion: 'alta de prueba', canal: 'test' });
  await db.query('UPDATE contactos SET fecha_ultimo_contacto = $1 WHERE id = $2', [new Date(Date.now() - 30 * 86400000).toISOString(), alta2.id]);
  await contactos.actualizarPerfilOperativo(alta2.telefono, 'sofia', { capacidad_ofrecida: 1 }, { confianza: 'declarado', fuente: 'test' });

  const scriptMarcar = `
    const contactos = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/contactos'))});
    contactos.marcarSeguimientoRelacionSiCorresponde('${alta2.id}', 14).then(r => console.log(JSON.stringify({ marco: !!r })));
  `;
  const salida1 = enProcesoNuevo(scriptMarcar);
  assert(JSON.parse(salida1).marco === true, 'Un proceso Node marca el seguimiento de un proveedor');

  const scriptLeer = `
    const contactos = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/contactos'))});
    const supplierFollowUp = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/supplierFollowUp'))});
    contactos.buscarPorTelefono('${alta2.telefono}', 'sofia').then(c => supplierFollowUp.evaluarPrioridad(c)).then(r => console.log(JSON.stringify({ sigueSiendoCandidato: r !== null })));
  `;
  const salida2 = enProcesoNuevo(scriptLeer);
  assert(JSON.parse(salida2).sigueSiendoCandidato === false, 'Un proceso Node COMPLETAMENTE NUEVO (simula reinicio) respeta el anti-duplicado que marcó el proceso anterior — no se pierde con el reinicio');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);

  for (const id of [idContacto, alta2.id]) { try { await contactos.eliminarContacto(id); } catch {} }
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error corriendo las pruebas:', e);
  if (idContacto) { try { await contactos.eliminarContacto(idContacto); } catch {} }
  process.exit(1);
});
