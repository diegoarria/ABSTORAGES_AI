// ── FASE 4 — Exception Management (prioridad 4) ──────────────────────────────
// Pedido explícito del usuario (01-dic-2026): detectar folios sin unidad y
// proponer alternativas — SOLO sugiere, nunca confirma ni reserva nada por
// su cuenta (eso sigue pasando por sofiaOperacion.aprobar() + capacityCommitmentManager.js).
//
// La detección de "nadie respondió"/"capacidad agotada"/"compromiso vencido"
// YA EXISTE en sofiaOperacion.js (SIN_RESPUESTA, SIN_UNIDAD) y en
// capacityCommitmentManager.tickExpiracion() — esto no los duplica, se
// engancha al resultado (folio en estado "sin_unidad") para dar el paso que
// faltaba: "y ahora qué alternativas hay".
const contactos = require('./contactos');
const colocaciones = require('./colocaciones');
const supplierScore = require('./supplierScore');
const actividadBus = require('./actividadBus');

const feed = e => actividadBus.emitir({ agente: 'SOFIA', ...e });

// Candidatos no probados todavía para esta ruta — reusa el MISMO ranking
// explicable de Fase 2, solo excluyendo a quien ya se intentó.
async function buscarAlternativas({ origen, destino, tipoUnidad, folio, excluirTelefonos = [] }) {
  const excluidos = new Set(excluirTelefonos.map(colocaciones.tel10));
  const todos = await contactos.listarPorAgente('sofia', { tipo: 'proveedor' });
  const candidatos = todos.filter(c => c.telefono && !excluidos.has(colocaciones.tel10(c.telefono)) && !/Estatus en catálogo: (Baja|Suspendido)/i.test(c.notas || ''));
  if (!candidatos.length) return [];
  const ranking = await supplierScore.generarRanking({ origen, destino, tipoUnidad, folio }, candidatos.map(c => ({ id: c.id, nombre: c.nombre_completo, telefono: c.telefono, rutas: c.rutas || '' })));
  // Solo alternativas con alguna coincidencia de ruta real — nunca se
  // sugiere a alguien sin ningún dato de esa ruta como si fuera viable.
  return ranking.filter(r => r.tipoMatchRuta !== 'sin_dato').slice(0, 5);
}

// Revisa folios que se quedaron sin unidad y, si no se les ha avisado antes
// (colocaciones.marcarAviso — reusa el mecanismo genérico que ya existe,
// sin agregar un campo nuevo), busca alternativas y lo deja en el feed para
// que el equipo decida. Un solo aviso por folio, nunca en bucle.
async function revisarFoliosSinUnidad() {
  const pendientes = colocaciones.todas().filter(c => c.estado === 'sin_unidad' && !c.avisos?.excepcionAlternativas);
  const resultados = [];
  for (const c of pendientes) {
    colocaciones.marcarAviso(c.folio, 'excepcionAlternativas'); // antes de buscar — nunca re-alertar en bucle si algo falla a medias
    const yaIntentados = Object.values(c.proveedores).map(p => p.tel);
    let alternativas = [];
    try { alternativas = await buscarAlternativas({ origen: c.origen, destino: c.destino, tipoUnidad: c.tipo_unidad, folio: c.folio, excluirTelefonos: yaIntentados }); }
    catch (e) { console.error('[exceptionManagement] Error buscando alternativas:', e.message); }
    const mensaje = alternativas.length
      ? `Folio ${c.folio} (${c.origen} → ${c.destino}) sin unidad — ${alternativas.length} alternativa(s) sin probar: ${alternativas.map(a => a.nombre).join(', ')}`
      : `Folio ${c.folio} (${c.origen} → ${c.destino}) sin unidad — no se encontró ninguna alternativa con datos de ruta reales. Revisar manualmente o considerar desarrollar la red en esta ruta.`;
    feed({ tipo: 'EXCEPCION_ALTERNATIVAS', mensaje, metadata: { folio: c.folio, alternativas: alternativas.map(a => a.telefono) } });
    resultados.push({ folio: c.folio, alternativas });
  }
  return resultados;
}

function iniciar() {
  const CHEQUEO_MS = Number(process.env.SOFIA_EXCEPCIONES_CHEQUEO_MS || 20 * 60 * 1000);
  setInterval(() => revisarFoliosSinUnidad().catch(e => console.error('[exceptionManagement]', e.message)), CHEQUEO_MS);
  console.log('[exceptionManagement] Activo — revisa folios sin unidad cada', Math.round(CHEQUEO_MS / 60000), 'min y propone alternativas (nunca reserva nada solo)');
}

module.exports = { buscarAlternativas, revisarFoliosSinUnidad, iniciar };
