#!/usr/bin/env node
// ── Pruebas FASE 1 — memoria operativa estructurada del proveedor ───────────
// Pedido explícito del usuario (01-dic-2026): validar extracción,
// persistencia, actualización, contradicciones y recuperación entre
// conversaciones del nuevo `perfil_operativo` en contactos.js.
//
// Determinístico, sin llamar al modelo (a diferencia de scripts/golden-tests.js)
// — esto prueba la lógica de merge/confianza, no el prompt. Corre contra el
// almacenamiento real de contactos.js (Postgres si hay DATABASE_URL, archivo
// si no) y limpia el contacto de prueba al final, pase lo que pase.
//
// LÍMITE HONESTO: en esta máquina corre en modo archivo (sin DATABASE_URL) —
// no valida el camino de Postgres de producción, solo la lógica de merge
// (que es la misma en los dos modos, ver contactos.js).
//
// Uso: node scripts/test-perfil-proveedor.js
const contactos = require('../backend/services/contactos');

const TEL_PRUEBA = '+528190000001';
let idPrueba = null;
let fallas = [];

function assert(cond, msg) {
  if (!cond) fallas.push(msg);
  console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`);
}

async function limpiar() {
  if (idPrueba) {
    try { await contactos.eliminarContacto(idPrueba); console.log('(contacto de prueba eliminado)'); }
    catch (e) { console.error('No se pudo limpiar el contacto de prueba:', e.message); }
  }
}

async function main() {
  console.log('── Pruebas FASE 1: perfil operativo del proveedor ──────────\n');

  // 0. Sin contacto dado de alta: no debe crear nada por su cuenta.
  const sinContacto = await contactos.actualizarPerfilOperativo('+528199999999', 'sofia', { flota_total: 10 });
  assert(sinContacto === null, 'No crea un contacto nuevo por su cuenta si el teléfono no está registrado');

  // 1. Alta del proveedor de prueba (como lo haría un cierre real)
  const alta = await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: 'Proveedor Prueba Fase1', telefono: TEL_PRUEBA, resumen_interaccion: 'Alta de prueba FASE 1', canal: 'test' });
  idPrueba = alta.id;
  assert(!!idPrueba, 'Se da de alta el proveedor de prueba');

  // 2. Primera extracción: flota + capacidad + ruta + tarifa en un solo mensaje
  let perfil = await contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', {
    flota_total: 15,
    capacidad_semanal_potencial: 4,
    rutas: [{ origen: 'Monterrey', destino: 'Ciudad de México', frecuencia: 'frecuente' }],
    tarifas: [{ origen: 'Monterrey', destino: 'Ciudad de México', tarifa: 45000 }],
  }, { confianza: 'declarado', fuente: 'test-conversacion-1' });
  assert(perfil.flota_total.valor === 15 && perfil.flota_total.confianza === 'declarado', 'Extrae flota_total de un solo mensaje con varios datos');
  assert(perfil.rutas.length === 1 && perfil.rutas[0].origen === 'Monterrey' && perfil.rutas[0].destino === 'Ciudad de México', 'Extrae ruta direccional (Monterrey → CDMX)');
  assert(perfil.tarifas.length === 1 && perfil.tarifas[0].tarifa === 45000, 'Extrae tarifa histórica de la ruta');

  // 3. Recuperación entre "conversaciones" (otra llamada, mismo teléfono) —
  //    simula que esto se consulta semanas después, en un chat nuevo.
  const recuperado = await contactos.obtenerPerfilOperativo(TEL_PRUEBA, 'sofia');
  assert(recuperado && recuperado.flota_total.valor === 15, 'Recupera el perfil completo en una "conversación" distinta (no depende del historial de chat)');

  // 4. Ruta en el sentido CONTRARIO debe quedar como entrada aparte, no fusionarse
  perfil = await contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', {
    rutas: [{ origen: 'Ciudad de México', destino: 'Monterrey', frecuencia: 'ocasional' }],
  }, { confianza: 'declarado', fuente: 'test-conversacion-2' });
  assert(perfil.rutas.length === 2, 'Ruta en sentido contrario se guarda aparte (direccional), no se asume el otro sentido');

  // 5. Contradicción: mismo campo, valor distinto, misma confianza → se
  //    actualiza (info más reciente) pero queda marcada la contradicción y el
  //    valor viejo no se pierde (historial).
  perfil = await contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', { flota_total: 20 }, { confianza: 'declarado', fuente: 'test-conversacion-3' });
  assert(perfil.flota_total.valor === 20, 'Un dato declarado más reciente reemplaza al anterior');
  assert(perfil.flota_total.contradiccion_con_valor_anterior === 15, 'Queda marcada la contradicción con el valor anterior (15)');
  assert(Array.isArray(perfil.flota_total.historial) && perfil.flota_total.historial.some(h => h.valor === 15), 'El valor anterior (15) se conserva en el historial, no se pierde');

  // 6. "confirmado" sí puede subir la confianza de un dato declarado
  perfil = await contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', { flota_total: 22 }, { confianza: 'confirmado', fuente: 'test-confirmado-por-viaje-real' });
  assert(perfil.flota_total.valor === 22 && perfil.flota_total.confianza === 'confirmado', 'Un dato "confirmado" reemplaza a uno "declarado"');

  // 7. Nunca degradar: un "inferido" NO debe pisar un "confirmado" vigente
  perfil = await contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', { flota_total: 5 }, { confianza: 'inferido', fuente: 'test-inferencia-erronea' });
  assert(perfil.flota_total.valor === 22 && perfil.flota_total.confianza === 'confirmado', 'Un dato "inferido" NUNCA sobreescribe uno "confirmado" vigente (protección de confianza)');

  // 8. Vencimiento — se calcula al leer, nunca se escribe a mano, y no borra
  //    el dato ni su confianza original.
  const campoViejo = { valor: 99, confianza: 'declarado', obtenido_en: new Date(Date.now() - 200 * 86400000).toISOString(), actualizado_en: new Date(Date.now() - 200 * 86400000).toISOString(), fuente: 'test' };
  assert(contactos.confianzaEfectiva(campoViejo) === 'vencido', 'Un dato con más de 90 días sin actualizar se trata como vencido al leerlo');
  assert(campoViejo.confianza === 'declarado', 'El vencimiento no muta el dato original (sigue marcado "declarado" por dentro)');
  const campoFresco = { valor: 1, confianza: 'declarado', obtenido_en: new Date().toISOString(), actualizado_en: new Date().toISOString(), fuente: 'test' };
  assert(contactos.confianzaEfectiva(campoFresco) === 'declarado', 'Un dato reciente NO se trata como vencido');

  // 9. "no inventar": no manda flota_total si no vino en los cambios
  const antes = await contactos.obtenerPerfilOperativo(TEL_PRUEBA, 'sofia');
  const despues = await contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', { capacidad_ofrecida: 3 }, { confianza: 'declarado', fuente: 'test-solo-un-campo' });
  assert(despues.flota_total.valor === antes.flota_total.valor, 'Actualizar un campo no toca los demás que no vinieron en el mensaje');
  assert(despues.capacidad_ofrecida.valor === 3, 'Captura capacidad_ofrecida como campo independiente');

  // 10. Concurrencia (01-dic-2026): dos actualizaciones a campos DISTINTOS
  //     del mismo proveedor, lanzadas en paralelo — la cola por teléfono
  //     (ver _colaPerfilOperativo en contactos.js) debe serializarlas, no
  //     perder ninguna. Mismo escenario que scripts/test-perfil-proveedor-postgres.js,
  //     aquí en modo archivo.
  await Promise.all([
    contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', { unidades_reservadas: 2 }, { confianza: 'declarado', fuente: 'test-concurrencia-A' }),
    contactos.actualizarPerfilOperativo(TEL_PRUEBA, 'sofia', { unidades_confirmadas: 1 }, { confianza: 'declarado', fuente: 'test-concurrencia-B' }),
  ]);
  const perfilConcurrencia = await contactos.obtenerPerfilOperativo(TEL_PRUEBA, 'sofia');
  assert(perfilConcurrencia.unidades_reservadas?.valor === 2 && perfilConcurrencia.unidades_confirmadas?.valor === 1, 'Dos actualizaciones concurrentes a campos distintos del mismo proveedor se preservan ambas (sin perderse entre sí)');

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`} (${10 - fallas.length}/10 grupos de aserciones ok)`);
  await limpiar();
  process.exit(fallas.length ? 1 : 0);
}

main().catch(async e => {
  console.error('Error corriendo las pruebas:', e);
  await limpiar();
  process.exit(1);
});
