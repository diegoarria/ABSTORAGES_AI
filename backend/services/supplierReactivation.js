// ── FASE 4 — Supplier Reactivation (prioridad 3) ─────────────────────────────
// Pedido explícito del usuario (01-dic-2026): proveedores inactivos que
// trabajaron una ruta que HOY necesitamos (routeCoverage.js, prioridad 1).
//
// Reutiliza supplierFollowUp.js TAL CUAL para priorizar y enviar — una
// reactivación ES un seguimiento de relación con un motivo específico, no un
// motor ni una plantilla ni un candado paralelo.
const contactos = require('./contactos');
const colocaciones = require('./colocaciones');
const routeCoverage = require('./routeCoverage');
const supplierFollowUp = require('./supplierFollowUp');

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

// Proveedores con historial REAL en una ruta débil, pero sin actividad
// reciente — candidatos de reactivación con motivo concreto y verificable
// (nunca "porque sí"). Reusa supplierFollowUp.evaluarPrioridad para decidir
// si de verdad amerita (respeta el mismo anti-duplicado y ventana mínima).
async function candidatosReactivacion({ limite } = {}) {
  const rutasDebiles = await routeCoverage.rutasQueNecesitanDesarrollo();
  const vistos = new Set();
  const candidatos = [];
  for (const ruta of rutasDebiles) {
    const historialRuta = colocaciones.todas().filter(c => c.ganador && norm(c.origen) === norm(ruta.origen) && norm(c.destino) === norm(ruta.destino));
    for (const h of historialRuta) {
      const tel = colocaciones.tel10(h.ganador.tel);
      if (vistos.has(tel)) continue;
      vistos.add(tel);
      const contacto = await contactos.buscarPorTelefono(h.ganador.tel, 'sofia');
      if (!contacto) continue;
      const prioridad = await supplierFollowUp.evaluarPrioridad(contacto);
      if (!prioridad) continue; // ya se le dio seguimiento hace poco, o no amerita todavía
      candidatos.push({ ...prioridad, rutaDesarrollo: `${ruta.origen} → ${ruta.destino}`, categoriaCobertura: ruta.categoria, motivoCorto: `tenemos poca cobertura en ${ruta.origen}-${ruta.destino} y tú ya la trabajaste con nosotros antes` });
    }
  }
  candidatos.sort((a, b) => b.pesoTotal - a.pesoTotal);
  return limite ? candidatos.slice(0, limite) : candidatos;
}

// Envío — delega 100% en supplierFollowUp (misma plantilla aprobada, mismo
// candado atómico anti-duplicado, mismo respeto a horario/pausa/Kapso).
function enviarReactivacion(candidato) {
  return supplierFollowUp.enviarSeguimiento(candidato);
}

module.exports = { candidatosReactivacion, enviarReactivacion };
