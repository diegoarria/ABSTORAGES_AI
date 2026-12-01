#!/usr/bin/env node
// ── Pruebas FASE 3 — Supplier Follow-up Intelligence ─────────────────────────
// Pedido explícito del usuario (01-dic-2026, section 6): seguimiento
// duplicado, proveedor que responde después de un seguimiento, proveedor sin
// interacción reciente, y fallos de comunicación con Kapso.
//
// NUNCA manda un WhatsApp real: se intercepta whatsappProactivo.enviarPlantillaSinCandado
// en memoria, solo dentro de este proceso de prueba.
//
// Se simula que la plantilla YA quedó aprobada por Meta (variable de entorno
// seteada ANTES del require, porque supplierFollowUp.js la lee una sola vez
// al cargar) — el caso "todavía sin aprobar" tiene su propia prueba aparte
// en scripts/test-plantilla-seguimiento-pendiente.js, en un proceso limpio.
process.env.KAPSO_TEMPLATE_SEGUIMIENTO_RELACION = 'seguimiento_relacion_proveedor_test';
const contactos = require('../backend/services/contactos');
const whatsappProactivo = require('../backend/services/whatsappProactivo');
const supplierFollowUp = require('../backend/services/supplierFollowUp');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

const contactosCreados = [];
// NOTA: esta prueba corre en modo ARCHIVO (sin DATABASE_URL) — se aprovecha
// que buscarPorTelefono() regresa la MISMA referencia de la cache en ese
// modo para poder "adelantar" la fecha de último contacto sin esperar N
// días de verdad. En modo Postgres buscarPorTelefono() regresa una fila
// nueva cada vez, así que este truco no aplicaría ahí (ver limitaciones).
async function altaProveedorInactivo(nombre, telefono, diasSinContacto) {
  const c = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: nombre, telefono, resumen_interaccion: 'alta de prueba FASE 3', canal: 'test' });
  contactosCreados.push(c.id);
  const real = await contactos.buscarPorTelefono(telefono, 'sofia');
  if (real) real.fecha_ultimo_contacto = new Date(Date.now() - diasSinContacto * 86400000).toISOString();
  return c;
}

async function main() {
  console.log('── Pruebas FASE 3: Supplier Follow-up Intelligence ──────────\n');

  // 1. Proveedor con interacción RECIENTE — nunca se le da seguimiento de relación
  const reciente = await altaProveedorInactivo('Proveedor Reciente FASE3', '+528190000020', 1);
  const prioridadReciente = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(reciente.telefono, 'sofia'));
  assert(prioridadReciente === null, 'Un proveedor contactado ayer NUNCA entra al seguimiento de relación (no hace falta todavía)');

  // 2. Proveedor SIN interacción reciente y SIN ninguna señal real (sin
  //    perfil operativo, sin historial) — no se inventa un motivo.
  const sinSenales = await altaProveedorInactivo('Proveedor Sin Señales FASE3', '+528190000021', 60);
  const prioridadSinSenales = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(sinSenales.telefono, 'sofia'));
  assert(prioridadSinSenales === null, 'Sin ninguna señal real (sin ruta/capacidad/historial), no se inventa un motivo para darle seguimiento');

  // 3. Proveedor sin interacción reciente CON ruta prioritaria declarada —
  //    sí debe entrar, con el motivo correcto.
  const conRuta = await altaProveedorInactivo('Proveedor Con Ruta FASE3', '+528190000022', 45);
  await contactos.actualizarPerfilOperativo(conRuta.telefono, 'sofia', { rutas: [{ origen: 'Monterrey', destino: 'Guadalajara', frecuencia: 'frecuente' }] }, { confianza: 'declarado', fuente: 'test' });
  const prioridadConRuta = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(conRuta.telefono, 'sofia'));
  assert(prioridadConRuta !== null, 'Proveedor sin interacción reciente pero con ruta PRIORITARIA declarada sí entra al seguimiento');
  assert(prioridadConRuta.razones.some(r => r.texto.includes('ruta prioritaria')), 'La razón explica que es por cubrir una ruta prioritaria');
  assert(supplierFollowUp.esRutaPrioritaria('Monterrey', 'Guadalajara') && !supplierFollowUp.esRutaPrioritaria('Monterrey', 'Puebla'), 'Solo las 8 rutas prioritarias cuentan como tal — una ruta cualquiera no');

  // 4. Seguimiento DUPLICADO — si ya se le dio seguimiento hace poco, no se repite
  await contactos.marcarSeguimientoRelacion(conRuta.id);
  const prioridadTrasSeguimiento = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(conRuta.telefono, 'sofia'));
  assert(prioridadTrasSeguimiento === null, 'Justo después de un seguimiento, NO se vuelve a proponer el mismo proveedor (evita duplicados)');

  // 5. Proveedor que RESPONDE después de un seguimiento — su fecha_ultimo_contacto
  //    se actualiza (esto ya lo hace memory.addMessage/contactos.upsertContacto
  //    en el flujo real) y deja de necesitar seguimiento.
  const conRutaActualizado = await contactos.buscarPorTelefono(conRuta.telefono, 'sofia');
  conRutaActualizado.fecha_ultimo_contacto = new Date().toISOString(); // simula que acaba de responder
  const prioridadTrasResponder = await supplierFollowUp.evaluarPrioridad(conRutaActualizado);
  assert(prioridadTrasResponder === null, 'Un proveedor que responde después del seguimiento ya no aparece como pendiente');

  // 6. Capacidad declarada libre también cuenta como señal
  const conCapacidad = await altaProveedorInactivo('Proveedor Con Capacidad FASE3', '+528190000023', 30);
  await contactos.actualizarPerfilOperativo(conCapacidad.telefono, 'sofia', { capacidad_ofrecida: 2 }, { confianza: 'declarado', fuente: 'test' });
  const prioridadCapacidad = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(conCapacidad.telefono, 'sofia'));
  assert(prioridadCapacidad !== null && prioridadCapacidad.razones.some(r => r.texto.includes('capacidad disponible')), 'Capacidad declarada y libre también es motivo válido de seguimiento');

  // 7. Fallo de comunicación con Kapso — enviarSeguimiento no debe tronar, y
  //    SÍ debe marcar el intento (no reintentar a ciegas).
  const original = whatsappProactivo.enviarPlantillaSinCandado;
  whatsappProactivo.enviarPlantillaSinCandado = async () => { throw new Error('ECONNRESET simulado (falla de Kapso)'); };
  try {
    const antesDelIntento = (await contactos.buscarPorTelefono(conCapacidad.telefono, 'sofia')).ultimo_seguimiento_relacion_en;
    const resultado = await supplierFollowUp.enviarSeguimiento(prioridadCapacidad);
    assert(resultado.enviado === false && !!resultado.error, 'Un fallo de comunicación con Kapso se reporta como no-enviado, sin tronar el proceso');
    const despuesDelIntento = (await contactos.buscarPorTelefono(conCapacidad.telefono, 'sofia')).ultimo_seguimiento_relacion_en;
    assert(despuesDelIntento && despuesDelIntento !== antesDelIntento, 'El intento SÍ se marca aunque Kapso falle (no se reintenta a ciegas en el siguiente tick)');
  } finally {
    whatsappProactivo.enviarPlantillaSinCandado = original;
  }

  // 8. Envío exitoso (simulado) — marca, llama la plantilla correcta, y
  //    arma el motivo según la razón de mayor peso.
  const conRuta2 = await altaProveedorInactivo('Proveedor Envio Exitoso FASE3', '+528190000024', 50);
  await contactos.actualizarPerfilOperativo(conRuta2.telefono, 'sofia', { rutas: [{ origen: 'Ciudad de México', destino: 'Monterrey', frecuencia: 'ocasional' }] }, { confianza: 'declarado', fuente: 'test' });
  const prio2 = await supplierFollowUp.evaluarPrioridad(await contactos.buscarPorTelefono(conRuta2.telefono, 'sofia'));
  let llamadaCapturada = null;
  whatsappProactivo.enviarPlantillaSinCandado = async (agente, to, sid, variables) => { llamadaCapturada = { agente, to, sid, variables }; return { status: 'ok' }; };
  try {
    const r = await supplierFollowUp.enviarSeguimiento(prio2);
    assert(r.enviado === true, 'Un envío exitoso se reporta como enviado');
    assert(llamadaCapturada && llamadaCapturada.to === conRuta2.telefono, 'Se manda al proveedor correcto');
    assert(llamadaCapturada.variables['2'].includes('Ciudad de México') || llamadaCapturada.variables['2'].includes('Monterrey'), 'El motivo ({{2}}) es contextual a ESTE proveedor (menciona su ruta), no un texto genérico fijo');
  } finally {
    whatsappProactivo.enviarPlantillaSinCandado = original;
  }

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error corriendo las pruebas:', e);
  for (const id of contactosCreados) { try { await contactos.eliminarContacto(id); } catch {} }
  process.exit(1);
});
