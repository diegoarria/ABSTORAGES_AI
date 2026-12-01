#!/usr/bin/env node
// ── Prueba de integridad del marcador PERFIL_PROVEEDOR_ACTUALIZADO ──────────
// Pedido explícito del usuario (01-dic-2026, punto 4): esta señal es la
// ÚNICA, entre todas las de SOFIA, que trae objetos anidados (rutas[],
// tarifas[] con sus propios {}), así que el patrón no-greedy que usan las
// demás señales en limpiarControlParaCliente() cortaría en la primera "}"
// interna y dejaría JSON roto visible al proveedor — bug real que se
// encontró y corrigió en esta misma Fase 1 (ver server-lite.js).
//
// LÍMITE HONESTO: server-lite.js es el entrypoint completo (levanta el
// servidor, conexiones, schedulers) — no se puede hacer require() de él en
// una prueba sin arrancar toda la app. Por eso aquí se reproduce el mismo
// patrón de regex EXACTO que vive ahí, con una nota para mantenerlos en
// sincronía si alguno cambia. Si tocas la regex en server-lite.js, toca
// también esta constante.
const REGEX_LIMPIEZA = /PERFIL_PROVEEDOR_ACTUALIZADO:\s*\{.*\}/gi; // debe ser IDÉNTICA a la de server-lite.js
const REGEX_EXTRACCION = /PERFIL_PROVEEDOR_ACTUALIZADO\s*:\s*(\{[^\n]+\})/i; // debe ser IDÉNTICA al patrón que arma json() en sofiaOperacion.js

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

console.log('── Integridad del marcador PERFIL_PROVEEDOR_ACTUALIZADO ─────\n');

// 1. Caso real: objeto con arrays anidados (rutas + tarifas), una sola línea.
const msg1 = 'Perfecto, me quedo al pendiente.\nPERFIL_PROVEEDOR_ACTUALIZADO: {"flota_total":15,"rutas":[{"origen":"Monterrey","destino":"Ciudad de México","frecuencia":"frecuente"}],"tarifas":[{"origen":"Monterrey","destino":"Ciudad de México","tarifa":45000}]}';
const limpio1 = msg1.replace(REGEX_LIMPIEZA, '').trim();
assert(limpio1 === 'Perfecto, me quedo al pendiente.', 'Limpieza para el proveedor: quita la señal COMPLETA, incluyendo los objetos anidados, sin dejar JSON roto');
assert(!limpio1.includes('{') && !limpio1.includes('}'), 'No queda ninguna llave suelta visible para el proveedor');

const m1 = msg1.match(REGEX_EXTRACCION);
assert(!!m1, 'La extracción SÍ encuentra la señal con objetos anidados');
let parsed1 = null;
assert((() => { try { parsed1 = JSON.parse(m1[1]); return true; } catch { return false; } })(), 'El JSON capturado es válido y parsea completo (no se corta a medias)');
assert(parsed1 && parsed1.rutas.length === 1 && parsed1.tarifas.length === 1, 'Se recupera el contenido completo de los arrays anidados, no solo el primer nivel');

// 2. Dos señales en líneas separadas en el mismo mensaje — no deben
//    mezclarse ni perderse entre sí.
const msg2 = 'Va, entendido.\nOFERTA_PROVEEDOR: {"disponible":false}\nPERFIL_PROVEEDOR_ACTUALIZADO: {"flota_total":9}';
const RE_OFERTA = /OFERTA_PROVEEDOR\s*:\s*\{[^\n]+\}/i;
const RE_PERFIL = /PERFIL_PROVEEDOR_ACTUALIZADO\s*:\s*\{[^\n]+\}/i;
assert(RE_OFERTA.test(msg2) && RE_PERFIL.test(msg2), 'Dos señales distintas en líneas separadas del mismo mensaje se detectan ambas, sin pisarse');
const soloPerfil = msg2.match(REGEX_EXTRACCION);
assert(soloPerfil && JSON.parse(soloPerfil[1]).flota_total === 9, 'La extracción de PERFIL_PROVEEDOR_ACTUALIZADO no se confunde con OFERTA_PROVEEDOR de la línea anterior');

// 3. Mensaje sin la señal — nunca debe inventar un match ni tronar.
const msg3 = 'Hola, todo bien por aquí.';
assert(msg3.match(REGEX_EXTRACCION) === null, 'Un mensaje sin la señal no genera ningún match falso');
assert(msg3.replace(REGEX_LIMPIEZA, '') === msg3, 'Un mensaje sin la señal queda intacto al limpiarlo');

// 4. Objeto vacío / solo con un campo — no debe romperse con arrays ausentes.
const msg4 = 'Ok.\nPERFIL_PROVEEDOR_ACTUALIZADO: {"capacidad_ofrecida":3}';
const m4 = msg4.match(REGEX_EXTRACCION);
let parsed4 = null;
assert((() => { try { parsed4 = JSON.parse(m4[1]); return true; } catch { return false; } })(), 'Un objeto con un solo campo (sin rutas/tarifas) también parsea bien');
assert(parsed4.rutas === undefined && parsed4.capacidad_ofrecida === 3, 'No inventa arrays vacíos que el modelo no mandó — el merge de contactos.js ya tolera que falten');

console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
process.exit(fallas.length ? 1 : 0);
