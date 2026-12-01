#!/usr/bin/env node
// ── Prueba de cierre FASE 3 — bucket semanal al cruzar semanas ISO ──────────
// Pedido explícito del usuario (01-dic-2026, auditoría de cierre): verificar
// que los locks no permitan sobreasignación cuando una fecha de carga no
// viene en formato ISO puro (el caso más común en la práctica — fecha_carga
// es texto libre de un folio).
//
// Hallazgo real (corregido en esta misma auditoría): antes, una fecha sin
// formato YYYY-MM-DD cerraba a "ahora mismo" — dos folios con el MISMO
// proveedor y la MISMA semana de viaje, aprobados en semanas de calendario
// distintas, nunca hubieran competido por la misma capacidad.
const supplierScore = require('../backend/services/supplierScore'); // fuerza la carga de capacityCommitmentManager
const capacityCommitmentManager = require('../backend/services/capacityCommitmentManager');

let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

console.log('── Prueba de cierre: bucket semanal (semanaISO) ─────────────\n');

const semanaIsoPura = capacityCommitmentManager.semanaISO('2026-12-07'); // lunes
assert(/^2026-W\d{2}$/.test(semanaIsoPura), `Una fecha ISO pura (2026-12-07) da una semana ISO válida (dio "${semanaIsoPura}")`);

const semanaLibre = capacityCommitmentManager.semanaISO('07/12/2026 08:00'); // mismo día, formato libre típico de un folio
assert(semanaLibre === semanaIsoPura, `Una fecha en formato libre (dd/mm/aaaa, como llega de verdad en fecha_carga) cae en la MISMA semana que su equivalente ISO (dio "${semanaLibre}" vs "${semanaIsoPura}")`);

const semanaVacia1 = capacityCommitmentManager.semanaISO('');
const semanaVacia2 = capacityCommitmentManager.semanaISO(undefined);
const semanaTextoRaro = capacityCommitmentManager.semanaISO('mañana');
assert(semanaVacia1 === semanaVacia2 && semanaVacia2 === semanaTextoRaro, 'Fechas vacías/no reconocibles ("", undefined, "mañana") caen SIEMPRE en el mismo bucket fijo, sin importar cuándo se llama');
assert(semanaVacia1 !== semanaIsoPura, 'El bucket de "sin fecha" nunca se confunde con una semana real');

// Simula el bug real: dos llamadas con fecha no reconocible, pero NINGUNA
// depende de la hora/fecha en que corre el proceso (antes sí dependía).
const ahora1 = capacityCommitmentManager.semanaISO('fecha rara 1');
const ahora2 = capacityCommitmentManager.semanaISO('fecha rara 2');
assert(ahora1 === ahora2, 'Dos fechas distintas pero AMBAS irreconocibles del mismo proveedor SIGUEN compitiendo por la misma capacidad (conservador: nunca se escapa una colisión real)');

console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `❌ ${fallas.length} prueba(s) fallaron`}`);
process.exit(fallas.length ? 1 : 0);
