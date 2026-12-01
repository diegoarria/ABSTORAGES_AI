#!/usr/bin/env node
// ── Prueba de cierre FASE 3 — plantilla de seguimiento SIN aprobar todavía ──
// Pedido explícito del usuario (01-dic-2026): verificar que el sistema
// gestione correctamente la aprobación pendiente de "seguimiento_relacion_proveedor"
// y que NUNCA intente mandar un mensaje no autorizado.
//
// Corre SIN configurar KAPSO_TEMPLATE_SEGUIMIENTO_RELACION a propósito — es
// el estado real de hoy (Meta todavía no la aprueba).
delete process.env.KAPSO_TEMPLATE_SEGUIMIENTO_RELACION;
const contactos = require('../backend/services/contactos');
const whatsappProactivo = require('../backend/services/whatsappProactivo');
const plantillasAprobadas = require('../backend/services/plantillasAprobadas');
const supplierFollowUp = require('../backend/services/supplierFollowUp');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

async function main() {
  console.log('── Prueba de cierre: plantilla de seguimiento sin aprobar ──\n');

  const plantilla = plantillasAprobadas.buscarPlantilla('sofia', null);
  assert(plantillasAprobadas.PLANTILLAS.sofia.find(p => p.nombre === 'Seguimiento de relación comercial').sid === null, 'Sin KAPSO_TEMPLATE_SEGUIMIENTO_RELACION seteada, el sid queda null (no un nombre adivinado)');

  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Plantilla Pendiente FASE3', telefono: '+528190000040', resumen_interaccion: 'alta de prueba', canal: 'test' });
  const real = await contactos.buscarPorTelefono(c.telefono, 'sofia');
  real.fecha_ultimo_contacto = new Date(Date.now() - 60 * 86400000).toISOString();
  await contactos.actualizarPerfilOperativo(c.telefono, 'sofia', { capacidad_ofrecida: 2 }, { confianza: 'declarado', fuente: 'test' });

  const candidato = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(c.telefono, 'sofia'));
  assert(candidato !== null, '(setup) el proveedor sí califica para seguimiento por sus señales');

  let seLlamoAKapso = false;
  const original = whatsappProactivo.enviarPlantillaSinCandado;
  whatsappProactivo.enviarPlantillaSinCandado = async () => { seLlamoAKapso = true; return { status: 'ok' }; };
  let resultado;
  try {
    resultado = await supplierFollowUp.enviarSeguimiento(candidato);
  } finally {
    whatsappProactivo.enviarPlantillaSinCandado = original;
  }
  assert(seLlamoAKapso === false, 'JAMÁS se llama a Kapso cuando la plantilla no está aprobada — ni un intento');
  assert(resultado.enviado === false && resultado.motivo === 'plantilla_no_aprobada', 'Se reporta explícitamente "plantilla_no_aprobada", no un error genérico');

  const despues = await contactos.buscarPorTelefono(c.telefono, 'sofia');
  assert(!despues.ultimo_seguimiento_relacion_en, 'No se marca el intento (no se quema la ventana anti-duplicado) — en cuanto Meta apruebe, este proveedor sigue siendo candidato real');

  // tick() completo tampoco debe intentar nada.
  let tickLlamoAKapso = false;
  whatsappProactivo.enviarPlantillaSinCandado = async () => { tickLlamoAKapso = true; return { status: 'ok' }; };
  try { await supplierFollowUp.tick(); } finally { whatsappProactivo.enviarPlantillaSinCandado = original; }
  assert(tickLlamoAKapso === false, 'El ciclo automático (tick) tampoco manda nada mientras la plantilla no esté aprobada');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  await contactos.eliminarContacto(c.id);
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(e => { console.error('Error:', e); process.exit(1); });
