#!/usr/bin/env node
// ── Pruebas FASE 1 — prospectos de proveedor (números desconocidos) ─────────
// Pedido explícito del usuario (01-dic-2026): valida que la info de un
// número NO registrado se conserve (nunca se pierde), que no se dupliquen
// prospectos para el mismo teléfono, que un número YA autorizado nunca cree
// un prospecto (va directo a su perfil real), y que vincular un prospecto a
// un proveedor existente fusione los datos sin perder confianza/historial.
//
// Determinístico, sin modelo. Limpia todo lo que crea al terminar.
const fs = require('fs');
const path = require('path');
const contactos = require('../backend/services/contactos');
const prospectos = require('../backend/services/prospectosProveedor');

const TEL_DESCONOCIDO = '+528190000003';
const TEL_AUTORIZADO = '+528190000004';
const PROSPECTOS_FILE = path.join(__dirname, '../data/prospectos-proveedor.json');
let fallas = [];
let idContactoAutorizado = null;
let idsProspectoDePrueba = [];

function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

function limpiarArchivoProspectos() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROSPECTOS_FILE, 'utf8'));
    raw.prospectos = (raw.prospectos || []).filter(p => !idsProspectoDePrueba.includes(p.id));
    fs.writeFileSync(PROSPECTOS_FILE, JSON.stringify(raw, null, 2));
  } catch (e) { console.error('No se pudo limpiar el archivo de prospectos:', e.message); }
}

async function main() {
  console.log('── Pruebas FASE 1: prospectos de proveedor ─────────────────\n');

  // 1. Número desconocido → se crea un PROSPECTO, no un contacto autorizado
  let r = await prospectos.registrarOActualizar(TEL_DESCONOCIDO, 'sofia', 'Transportes Prueba', { flota_total: 8, rutas: [{ origen: 'Toluca', destino: 'Monterrey', frecuencia: 'ocasional' }] }, { confianza: 'declarado', fuente: 'test' });
  assert(r.tipo === 'prospecto', 'Número desconocido se guarda como PROSPECTO, no como contacto autorizado');
  idsProspectoDePrueba.push(r.prospecto.id);
  assert(r.prospecto.perfil.flota_total.valor === 8, 'El prospecto conserva el dato extraído (flota_total)');
  const contactoFantasma = await contactos.buscarPorTelefono(TEL_DESCONOCIDO, 'sofia');
  assert(contactoFantasma === null, 'NUNCA se autoriza/crea un proveedor nuevo por su cuenta solo por tener datos de prospecto');

  // 2. Mismo número otra vez, OTRO dato → actualiza el MISMO prospecto, no crea uno nuevo
  r = await prospectos.registrarOActualizar(TEL_DESCONOCIDO, 'sofia', 'Transportes Prueba', { capacidad_ofrecida: 2 }, { confianza: 'declarado', fuente: 'test-2' });
  assert(r.tipo === 'prospecto' && r.prospecto.id === idsProspectoDePrueba[0], 'Un segundo mensaje del mismo número desconocido actualiza el MISMO prospecto (no duplica)');
  assert(r.prospecto.perfil.flota_total.valor === 8 && r.prospecto.perfil.capacidad_ofrecida.valor === 2, 'El prospecto acumula datos de varios mensajes sin perder los anteriores');
  const pendientes = prospectos.listarPendientes();
  assert(pendientes.filter(p => p.telefono === TEL_DESCONOCIDO).length === 1, 'Solo aparece UNA vez en la lista de pendientes (sin duplicados)');

  // 3. Número YA autorizado → va DIRECTO a su perfil real, nunca crea un prospecto
  const alta = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Autorizado Prueba', telefono: TEL_AUTORIZADO, resumen_interaccion: 'alta de prueba', canal: 'test' });
  idContactoAutorizado = alta.id;
  r = await prospectos.registrarOActualizar(TEL_AUTORIZADO, 'sofia', 'Proveedor Autorizado Prueba', { flota_total: 30 }, { confianza: 'declarado', fuente: 'test' });
  assert(r.tipo === 'contacto' && r.perfil.flota_total.valor === 30, 'Un número YA autorizado actualiza su perfil real directo — nunca genera un prospecto');
  assert(prospectos.buscarProspectoActivo(TEL_AUTORIZADO) === null, 'No queda ningún prospecto para un número ya autorizado');

  // 4. Vincular el prospecto de prueba a un proveedor existente (uno nuevo,
  //    para no mezclar con el del punto 3)
  const altaDestino = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Destino Vinculo', telefono: '+528190000005', resumen_interaccion: 'alta de prueba', canal: 'test' });
  const vinc = await prospectos.vincular(idsProspectoDePrueba[0], '+528190000005', 'sofia');
  assert(vinc.ok && vinc.perfil.flota_total.valor === 8, 'Vincular el prospecto fusiona su flota_total en el perfil del proveedor destino');
  assert(vinc.perfil.capacidad_ofrecida.valor === 2, 'Vincular el prospecto fusiona TODOS sus campos, no solo el primero');
  const vinc2 = await prospectos.vincular(idsProspectoDePrueba[0], '+528190000005', 'sofia');
  assert(vinc2.ok === false && vinc2.motivo === 'ya_vinculado', 'No se puede vincular el mismo prospecto dos veces');
  assert(!prospectos.listarPendientes().some(p => p.id === idsProspectoDePrueba[0]), 'Un prospecto ya vinculado desaparece de la lista de pendientes');

  // 5. Descartar un prospecto nuevo
  r = await prospectos.registrarOActualizar('+528190000006', 'sofia', 'Prospecto Descartable', { flota_total: 1 }, { confianza: 'declarado', fuente: 'test' });
  idsProspectoDePrueba.push(r.prospecto.id);
  prospectos.descartar(r.prospecto.id, 'número equivocado');
  assert(!prospectos.listarPendientes().some(p => p.id === r.prospecto.id), 'Un prospecto descartado ya no aparece en pendientes');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);

  // Limpieza
  limpiarArchivoProspectos();
  for (const id of [idContactoAutorizado, altaDestino.id]) { try { await contactos.eliminarContacto(id); } catch {} }
  console.log('(datos de prueba eliminados)');
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error corriendo las pruebas:', e);
  limpiarArchivoProspectos();
  process.exit(1);
});
