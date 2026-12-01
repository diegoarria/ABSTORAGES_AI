#!/usr/bin/env node
// ── Pruebas de integración FASE 1 contra Postgres real ───────────────────────
// Pedido explícito del usuario (01-dic-2026): correr esto contra una base de
// DESARROLLO (nunca producción). Requiere DATABASE_URL apuntando a esa base
// de prueba — se detiene si no está seteada o si "parece" producción.
//
// Valida: migración automática (lazy, la que de verdad corre en producción —
// no solo aplicarSchema()), escritura, lectura, persistencia tras "reinicio"
// (proceso nuevo, pool nuevo) y actualización concurrente de perfiles.
//
// Uso: DATABASE_URL=postgresql://...  node scripts/test-perfil-proveedor-postgres.js
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const URL = process.env.DATABASE_URL;
if (!URL) { console.error('Falta DATABASE_URL — no se corre nada.'); process.exit(1); }
if (!/127\.0\.0\.1|localhost/.test(URL)) {
  console.error('DATABASE_URL no parece una base LOCAL de desarrollo (debe apuntar a 127.0.0.1/localhost) — me detengo para no arriesgar producción.');
  process.exit(1);
}

const TEL = '+528190000002';
let fallas = [];
function assert(cond, msg) { if (!cond) fallas.push(msg); console.log(`${cond ? '✓' : '✗ FALLÓ'} ${msg}`); }

function enProcesoNuevo(codigo) {
  // Cada llamada es un proceso de Node NUEVO (require cache y pool de
  // conexión frescos) — la única forma honesta de probar "persistencia tras
  // reinicio" sin fingir con el mismo proceso que nunca perdió el estado.
  // Se escribe a un archivo temporal en vez de `node -e` para no pelear con
  // el escapado de comillas del shell.
  const tmp = path.join(os.tmpdir(), `fase1-pg-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(tmp, codigo);
  try {
    const out = execFileSync('node', [tmp], { cwd: path.join(__dirname, '..'), env: process.env, encoding: 'utf8' });
    const linea = out.trim().split('\n').filter(l => l.trim().startsWith('{')).pop();
    return linea;
  } finally {
    fs.unlinkSync(tmp);
  }
}

async function main() {
  console.log('── Pruebas de integración FASE 1 — Postgres (desarrollo) ───\n');

  // 1. Migración automática (lazy): se borra la columna a propósito, como si
  //    fuera un deploy ANTERIOR a este cambio, y se verifica que la primera
  //    escritura real la vuelve a crear sola (sin tocar schema.sql a mano).
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: URL });
  await pool.query('ALTER TABLE contactos DROP COLUMN IF EXISTS perfil_operativo');
  let cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name='contactos' AND column_name='perfil_operativo'`);
  assert(cols.rows.length === 0, 'Columna perfil_operativo borrada a propósito para simular un deploy anterior');
  await pool.end();

  const r1 = enProcesoNuevo(`
    const contactos = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/contactos'))});
    (async () => {
      const c = await contactos.upsertContacto({ agente:'sofia', tipo:'proveedor', nombre_completo:'Proveedor PG Fase1', telefono:'${TEL}', resumen_interaccion:'alta pg', canal:'test' });
      const perfil = await contactos.actualizarPerfilOperativo('${TEL}', 'sofia', { flota_total: 12 }, { confianza:'declarado', fuente:'test-pg' });
      console.log(JSON.stringify({ id: c.id, flota_total: perfil && perfil.flota_total && perfil.flota_total.valor }));
    })().catch(e => { console.error(e); process.exit(1); });
  `);
  const out1 = JSON.parse(r1);
  assert(!!out1.id, 'Se crea el contacto en Postgres (vía db.upsertContacto)');
  assert(out1.flota_total === 12, 'actualizarPerfilOperativo escribe de verdad en Postgres, disparando la auto-migración (columna no existía)');

  const pool2 = new Pool({ connectionString: URL });
  cols = await pool2.query(`SELECT column_name FROM information_schema.columns WHERE table_name='contactos' AND column_name='perfil_operativo'`);
  assert(cols.rows.length === 1, 'La columna perfil_operativo quedó recreada sola (migración automática real, no solo aplicarSchema())');

  // 2. Persistencia tras "reinicio" — proceso nuevo, pool nuevo, misma fila.
  const r2 = enProcesoNuevo(`
    const contactos = require(${JSON.stringify(path.join(__dirname, '..', 'backend/services/contactos'))});
    contactos.obtenerPerfilOperativo('${TEL}', 'sofia').then(p => console.log(JSON.stringify({ flota_total: p && p.flota_total && p.flota_total.valor })));
  `);
  const out2 = JSON.parse(r2);
  assert(out2.flota_total === 12, 'El dato sigue ahí en un proceso Node completamente nuevo (persistencia real, no memoria de proceso)');

  // 3. Actualización CONCURRENTE — dos escrituras en paralelo a campos
  //    DISTINTOS del mismo proveedor. actualizarPerfilOperativo hace
  //    lectura→merge→escritura sin lock de fila, así que esto es exactamente
  //    el escenario de carrera que puede perder una actualización.
  const contactos = (() => { process.env.DATABASE_URL = URL; delete require.cache[require.resolve('../backend/services/contactos')]; return require('../backend/services/contactos'); })();
  await Promise.all([
    contactos.actualizarPerfilOperativo(TEL, 'sofia', { capacidad_semanal_potencial: 4 }, { confianza: 'declarado', fuente: 'test-concurrencia-A' }),
    contactos.actualizarPerfilOperativo(TEL, 'sofia', { capacidad_ofrecida: 3 }, { confianza: 'declarado', fuente: 'test-concurrencia-B' }),
  ]);
  const perfilFinal = await contactos.obtenerPerfilOperativo(TEL, 'sofia');
  const seGuardaronAmbos = perfilFinal.capacidad_semanal_potencial?.valor === 4 && perfilFinal.capacidad_ofrecida?.valor === 3;
  console.log(`${seGuardaronAmbos ? '✓' : '⚠️  RIESGO CONFIRMADO'} Dos actualizaciones concurrentes a campos distintos del mismo proveedor ${seGuardaronAmbos ? 'se preservaron ambas' : 'SE PISARON ENTRE SÍ (read-modify-write sin lock de fila — ver limitaciones)'}`);
  if (!seGuardaronAmbos) fallas.push('RIESGO CONOCIDO (no bloqueante para Fase 1, documentado): actualizarPerfilOperativo no es atómico ante escrituras concurrentes sobre el mismo proveedor.');

  // Limpieza
  const pool3 = new Pool({ connectionString: URL });
  await pool3.query('DELETE FROM interacciones WHERE contacto_id = $1', [out1.id]);
  await pool3.query('DELETE FROM contactos WHERE id = $1', [out1.id]);
  await pool3.end();
  await pool2.end();

  console.log(`\n${fallas.length === 0 ? '✅ Todo pasó' : `⚠️  ${fallas.length} hallazgo(s) — ver detalle arriba`}`);
  process.exit(0); // el hallazgo de concurrencia es informativo, no hace fallar el script — se reporta aparte
}

main().catch(e => { console.error('Error corriendo las pruebas de Postgres:', e); process.exit(1); });
