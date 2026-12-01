// ── SOFIA — motor de operación ───────────────────────────────────────────────
// Cómo busca unidad SOFIA cuando entra una orden:
//   1. Ranking: los proveedores que cubren la ruta se ordenan por su
//      desempeño real (colocaciones.estadisticas).
//   2. Escalera: se contacta a los mejores (SOFIA_ESCALERA_TAMANO, default 3).
//      Si en SOFIA_ESCALERA_ESPERA_MIN nadie da una oferta, sigue la siguiente ola.
//   3. Seguimiento: un solo recordatorio a quien no contestó; luego "sin respuesta".
//   4. Ofertas: al llegar ofertas se arma el comparativo y se recomienda —
//      SOFIA NO adjudica sola, una persona aprueba (colocaciones.html).
//   5. Unidad asignada: se le pregunta al proveedor si ya salió y se avisa
//      al equipo de retrasos o falta de confirmación.
//   6. Horario: fuera de horario todo queda en cola (horarioContacto.js).
// Todo lo que sale a proveedores es por plantillas aprobadas. Cada paso queda
// en el feed "En vivo".
const colocaciones = require('./colocaciones');
const horario = require('./horarioContacto');
const agentPause = require('./agentPause');
const actividadBus = require('./actividadBus');
const whatsappProactivo = require('./whatsappProactivo');
const vapi = require('./vapi');
const notifier = require('./notifier');
const ordersStore = require('./ordersStore');
const saraProactivo = require('./saraProactivo');
const folioContexto = require('./folioContexto');
const difusionGeneral = require('./difusionGeneral');
const avisoPlannerDisponibilidad = require('./avisoPlannerDisponibilidad');
const supplierScore = require('./supplierScore'); // FASE 2 — Supplier Score & Smart Matching
const capacityCommitmentManager = require('./capacityCommitmentManager'); // FASE 3 — compromisos de capacidad
let _ultimoAvisoTarifa = new Map(); // teléfono → ts, evita mandar 5 correos si el proveedor insiste en varios mensajes seguidos

const OLA_TAM         = Number(process.env.SOFIA_ESCALERA_TAMANO || 3);
const ESPERA_OLA_MIN  = Number(process.env.SOFIA_ESCALERA_ESPERA_MIN || 20);
const RECORD_MIN      = Number(process.env.SOFIA_RECORDATORIO_MIN || 45);
const REVISION_MIN    = Number(process.env.SOFIA_SEGUIMIENTO_REVISION_MIN || 75); // cuánto esperar tras un "déjame reviso" antes de preguntar de nuevo, con tono amable
const SIN_RESP_MIN    = Number(process.env.SOFIA_SIN_RESPUESTA_MIN || 90);
const AVISO_OFERTA_MIN = Number(process.env.SOFIA_AVISO_OFERTA_MIN || 30);
const SEG_HORAS       = Number(process.env.SOFIA_SEGUIMIENTO_HORAS || 24);   // si no hay fecha de carga legible
const SEG_ESPERA_H    = Number(process.env.SOFIA_SEGUIMIENTO_ESPERA_H || 3);
const VIDA_MAX_H      = 72;
const SLA_URGENTE_MIN = Number(process.env.SOFIA_SLA_URGENTE_MIN || 60); // cliente top5: avisar al equipo si pasa esto sin ninguna oferta

let sendPush = async () => {};
const feed = e => actividadBus.emitir({ agente: 'SOFIA', ...e });
const push = p => sendPush(p).catch(() => {});
const minDesde = iso => (Date.now() - new Date(iso).getTime()) / 60000;
const pesos = n => (n == null ? 'sin precio' : '$' + Number(n).toLocaleString('es-MX'));
const ruta = c => `${c.origen || '?'} → ${c.destino || '?'}`;

function ordenDe(c) {
  return { folio: c.folio, empresa: c.empresa, origen: c.origen, destino: c.destino, ruta: ruta(c), tipo_unidad: c.tipo_unidad || 'caja seca', fecha_carga: c.fecha_carga || 'por confirmar', peso_toneladas: c.peso_toneladas || '', tipo_carga: c.tipo_carga || '', descripcion_carga: c.descripcion_carga || '', prioridad: c.urgente ? 'top5' : undefined, exigencia_calidad: c.exigencia_calidad };
}

// ── Alta de una búsqueda de unidad ──────────────────────────────────────────
// candidatos = proveedores ya filtrados por ruta y unidad
// FASE 2 (01-dic-2026): el orden de contacto ahora lo decide supplierScore.generarRanking
// (cumplimiento + incidencias + tiempo de respuesta + confirmaciones +
// disponibilidad + coincidencia exacta de ruta + tarifa) en vez del puntaje
// operativo simple de colocaciones.js. Si el ranking de Fase 2 falla por
// cualquier motivo, cae al criterio anterior (colocaciones.puntaje) — nunca
// se queda sin contactar a nadie por un error ahí.
async function rankearCandidatos(candidatos, { origen, destino, tipoUnidad } = {}) {
  try {
    const rankeados = await supplierScore.generarRanking({ origen, destino, tipoUnidad }, candidatos.map(p => ({ id: p.id, nombre: p.nombre, telefono: p.telefono, rutas: p.rutas || '' })));
    const porTel = new Map(rankeados.map(r => [colocaciones.tel10(r.telefono), r]));
    return candidatos
      .map(p => {
        const r = porTel.get(colocaciones.tel10(p.telefono));
        return { id: p.id, nombre: p.nombre, telefono: p.telefono, rutas: p.rutas || '', puntaje: (r ? r.score : 0) / 100, rankingExplicacion: r ? r.explicacion : null };
      })
      .sort((a, b) => b.puntaje - a.puntaje);
  } catch (e) {
    console.error('[sofiaOperacion] Error en ranking de Fase 2, se usa el puntaje operativo simple de respaldo:', e.message);
    return candidatos
      .map(p => ({ id: p.id, nombre: p.nombre, telefono: p.telefono, rutas: p.rutas || '', puntaje: colocaciones.puntaje(p.telefono) }))
      .sort((a, b) => b.puntaje - a.puntaje);
  }
}

async function iniciarBusqueda(lead, candidatos) {
  const pendientes = await rankearCandidatos(candidatos, { origen: lead.origen, destino: lead.destino, tipoUnidad: lead.tipo_unidad });
  const yaExistia = !!colocaciones.obtener(lead.folio);
  const c = colocaciones.crear({
    folio: lead.folio, origen: lead.origen, destino: lead.destino, tipo_unidad: lead.tipo_unidad,
    fecha_carga: lead.fecha_carga, empresa: lead.empresa || lead.nombre,
    peso_toneladas: lead.peso_toneladas, tipo_carga: lead.tipo_carga, descripcion_carga: lead.descripcion_carga,
    urgente: !!lead.urgente || /urgente/i.test(String(lead.requisitos || '')), exigencia_calidad: lead.exigencia_calidad, pendientes,
  });
  if (!c || yaExistia) return c;
  await lanzarOla(c.folio);
  return c;
}

async function lanzarOla(folio) {
  const c = colocaciones.obtener(folio);
  if (!c || c.estado !== 'buscando' || !c.pendientes.length) return false;
  if (agentPause.estaPausado('sofia')) return false;
  if (!horario.permitido(c.urgente)) {
    if (!c.avisos.enEspera) {
      colocaciones.marcarAviso(folio, 'enEspera');
      feed({ tipo: 'EN_ESPERA_HORARIO', mensaje: `Folio ${folio} (${ruta(c)}): fuera de horario de contacto (${horario.INICIO}:00–${horario.FIN}:00) — SOFIA empezará a contactar proveedores al abrir el horario` });
    }
    return false;
  }
  const ola = c.ola + 1;
  // Cliente urgente (top5) — pedido explícito del usuario (26-oct-2026): "no
  // al ahí se va, a lograrlo" — en vez de contactar OLA_TAM proveedores por
  // ola, contacta al doble de golpe para cerrar más rápido.
  const tamOla = c.urgente ? OLA_TAM * 2 : OLA_TAM;
  // Se re-rankea en cada ola (no se usa el score ya guardado en pendientes):
  // el historial/disponibilidad de un proveedor pudo cambiar desde que se
  // creó la búsqueda — mismo criterio que ya aplicaba el puntaje() anterior.
  const pendientesRankeados = await rankearCandidatos(c.pendientes, { origen: c.origen, destino: c.destino, tipoUnidad: c.tipo_unidad });
  const siguientes = pendientesRankeados.slice(0, tamOla);
  siguientes.forEach(p => colocaciones.marcarContactado(folio, p, ola));
  const orden = ordenDe(c);
  feed({ tipo: 'CONTACTANDO_PROVEEDORES', mensaje: `${c.urgente ? '🔴 URGENTE — ' : ''}Folio ${folio} (${ruta(c)}) — ola ${ola}: SOFIA contactó a ${siguientes.map(p => p.nombre).join(', ')}${c.pendientes.length ? ` · quedan ${c.pendientes.length} en espera` : ''}`, metadata: { folio, ola, urgente: c.urgente } });
  if (ola === 1) push({ title: c.urgente ? '🔴 SOFIA — búsqueda URGENTE (cliente top 5)' : '🚚 SOFIA está contactando proveedores', body: `Folio ${folio} · ${ruta(c)} · ${siguientes.map(p => p.nombre).join(', ')}`, tag: 'sofia-contactando', url: '/actividad.html', tipo: 'CONTACTANDO_PROVEEDORES', urgente: c.urgente });
  const provs = siguientes.map(p => ({ id: p.id, nombre: p.nombre, telefono: p.telefono, rutas: [], tipos_unidad: [], activo: true }));
  vapi.lanzarLlamadasProveedores(orden, provs)
    .then(r => feed({ tipo: 'VAPI_INICIADO', mensaje: `Folio ${folio} — ${r.llamadas} llamada(s) iniciada(s) en la ola ${ola}`, metadata: { folio, ...r } }))
    .catch(e => console.error('[sofiaOperacion] Error lanzando llamadas:', e.message));
  whatsappProactivo.preguntarDisponibilidadATodos(provs, orden).catch(e => console.error('[sofiaOperacion] Error preguntando disponibilidad:', e.message));
  return true;
}

// ── Ofertas ─────────────────────────────────────────────────────────────────
function avisarOferta(folio, quien) {
  const c = colocaciones.obtener(folio); if (!c) return;
  const comp = colocaciones.comparativo(c);
  const rec = comp.find(f => f.recomendado);
  feed({ tipo: 'OFERTA', mensaje: `Folio ${folio}: ${quien} tiene unidad${comp.find(f => f.nombre === quien)?.precio ? ` a ${pesos(comp.find(f => f.nombre === quien).precio)}` : ''} · ${comp.length} oferta(s) en total${rec ? ` · recomendado: ${rec.nombre} (${pesos(rec.precio)})` : ''}`, metadata: { folio } });
  push({ title: `📊 Oferta para el folio ${folio}`, body: `${comp.length} oferta(s)${rec ? ` · recomendado: ${rec.nombre} ${pesos(rec.precio)}` : ''} — entra a aprobar`, tag: 'oferta-' + folio, url: '/colocaciones.html', tipo: 'OFERTA', urgente: comp.length === 1 });

  // Primera oferta usable del folio → se le avisa a MARÍA/cliente de inmediato
  // (pedido explícito del usuario, 06-oct-2026). Solo una vez por folio.
  if (rec && !c.avisos.clienteAvisado) avisarClientePrimeraOferta(c, rec).catch(e => console.error('[sofiaOperacion] Error avisando al cliente:', e.message));
}

async function avisarClientePrimeraOferta(c, rec) {
  colocaciones.marcarAviso(c.folio, 'clienteAvisado'); // marca antes de await — nunca duplicar el aviso
  let orden;
  try { orden = await ordersStore.obtenerOrdenPorFolio(c.folio); } catch { orden = null; }
  const telefono = orden?.telefono;
  if (!telefono || telefono === '—') return;
  await saraProactivo.enviarUnidadConfirmada(telefono, orden.nombre, c.folio, rec.nombre, rec.precio);
  folioContexto.registrar(c.folio, {
    resumen: { telefono, empresa: c.empresa, origen: c.origen, destino: c.destino, tipo_unidad: c.tipo_unidad },
    notas: `SOFIA ya tiene unidad confirmada con ${rec.nombre}${rec.precio ? ` a ${pesos(rec.precio)}` : ''}. Le avisamos al cliente y está esperando que confirme si la sigue necesitando. Si el cliente confirma que sí (urgencia, "la necesito ya", "va", etc.), emite CONFIRMAR_UNIDAD_URGENTE: {"folio":"${c.folio}"} para que operaciones cierre con ese proveedor de inmediato.`,
    por: 'SOFIA (automático)',
  });
}

function ofertaPorLlamada(folio, proveedorId, datos) {
  const r = colocaciones.registrarOfertaVapi(folio, proveedorId, datos);
  if (r && datos.disponible) avisarOferta(folio, r.colocacion.proveedores[Object.keys(r.colocacion.proveedores).find(k => String(r.colocacion.proveedores[k].id) === String(proveedorId))]?.nombre || 'Un proveedor');
}

// ── Señales que SOFIA escribe en el chat con un proveedor ───────────────────
function json(respuesta, clave) {
  const m = String(respuesta || '').match(new RegExp(clave + '\\s*:\\s*(\\{[^\\n]+\\})'));
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function procesarSenales({ telefono, nombre, respuesta }) {
  try {
    colocaciones.registrarRespuesta(telefono);
    const quien = nombre || telefono;

    const of = json(respuesta, 'OFERTA_PROVEEDOR');
    if (of && typeof of.disponible === 'boolean') {
      const r = colocaciones.registrarOferta(telefono, of);
      if (r) {
        if (of.disponible) {
          avisarOferta(r.folio, quien);
          // FASE 3 — reserva PROVISIONAL de capacidad mientras se espera
          // aprobación humana (ver capacityCommitmentManager.js). Si no hay
          // techo declarado para este proveedor, nunca bloquea — solo queda
          // registrado. Se vence solo (TTL) si nadie aprueba a tiempo.
          const col = colocaciones.obtener(r.folio);
          if (col) {
            capacityCommitmentManager.reservarCapacidad({ folio: r.folio, proveedorTelefono: telefono, fecha: col.fecha_carga, origen: col.origen, destino: col.destino, tipoUnidad: col.tipo_unidad, unidades: 1, estadoInicial: 'reservado' })
              .then(res => { if (!res.ok) feed({ tipo: 'FLOTA_PROVEEDOR', mensaje: `Folio ${r.folio}: la oferta de ${quien} llega con la capacidad semanal declarada ya comprometida por otro(s) folio(s) — revisar antes de asignar` }); })
              .catch(e => console.error('[sofiaOperacion] Error reservando capacidad (Fase 3):', e.message));
          }
        } else feed({ tipo: 'OFERTA', mensaje: `Folio ${r.folio}: ${quien} no tiene unidad disponible` });
      }
    }

    // El servicio colocado más reciente de este proveedor que aún no termina
    const servicioActivo = () => colocaciones.todas()
      .filter(x => x.estado === 'colocado' && x.ganador && colocaciones.tel10(x.ganador.tel) === colocaciones.tel10(telefono) && !colocaciones.hitoAlcanzado(x, 'entregado'))
      .sort((a, b) => new Date(b.colocadoEn) - new Date(a.colocadoEn))[0];

    const est = json(respuesta, 'ESTATUS_UNIDAD');
    const HITO_DE = { unidad_confirmada: 'unidad_confirmada', llego_carga: 'llego_carga', cargado: 'cargado', salio: 'en_ruta', en_ruta: 'en_ruta', llego_destino: 'llego_destino', entregado: 'entregado', evidencia_recibida: 'evidencia' };
    if (est && (HITO_DE[est.estado] || est.estado === 'retraso')) {
      const c = servicioActivo() || (est.estado === 'evidencia_recibida' ? colocaciones.todas().filter(x => x.estado === 'colocado' && x.ganador && colocaciones.tel10(x.ganador.tel) === colocaciones.tel10(telefono)).sort((a, b) => new Date(b.colocadoEn) - new Date(a.colocadoEn))[0] : null);
      if (c) {
        const detalle = String(est.detalle || '').slice(0, 200);
        if (est.estado === 'retraso') colocaciones.registrarRetraso(c.folio, detalle);
        else colocaciones.marcarHito(c.folio, HITO_DE[est.estado], detalle);
        const etiqueta = { unidad_confirmada: 'confirmó unidad y operador', llego_carga: 'llegó a carga', cargado: 'ya cargó', salio: 'salió y va en ruta', en_ruta: 'va en ruta', llego_destino: 'llegó a destino', entregado: 'entregó', evidencia_recibida: 'mandó evidencia de entrega', retraso: 'REPORTA RETRASO' }[est.estado];
        feed({ tipo: 'SEGUIMIENTO_UNIDAD', mensaje: `Folio ${c.folio}: ${quien} ${etiqueta}${detalle ? ' — ' + detalle.slice(0, 160) : ''}`, metadata: { folio: c.folio, estado: est.estado } });
        if (est.estado === 'retraso') push({ title: `Retraso — folio ${c.folio}`, body: `${quien}: ${detalle || 'sin detalle'}. Avisa al cliente (MARÍA/ventas).`, tag: 'retraso-' + c.folio, url: '/actividad.html', tipo: 'RETRASO', urgente: true });
        if (est.estado === 'entregado') push({ title: `Entregado — folio ${c.folio}`, body: `${quien} reporta entrega. Falta confirmar evidencia.`, tag: 'entregado-' + c.folio, url: '/colocaciones.html', tipo: 'SEGUIMIENTO' });
        // Desempeño real en campo → Base de Datos — pedido explícito del
        // usuario (26-oct-2026): el perfil de relación (contactos.js) solo se
        // alimentaba de conversaciones de chat, nunca de cómo le fue de
        // verdad al proveedor en el viaje (puntual, con retraso, cumplió).
        // Esto cierra ese círculo: cada retraso y cada entrega quedan en su
        // bitácora de interacciones, que es justo lo que el perfil de
        // relación auto-generado lee para describir su confiabilidad real.
        if (est.estado === 'retraso' || est.estado === 'entregado') {
          const huboRetraso = (c.retrasos || []).length > 0;
          const resumen = est.estado === 'retraso'
            ? `Reportó retraso en el folio ${c.folio} (${ruta(c)}): ${detalle || 'sin detalle'}.`
            : `Entregó el folio ${c.folio} (${ruta(c)})${huboRetraso ? `, con ${c.retrasos.length} retraso(s) reportado(s) durante el viaje` : ', sin retrasos reportados'}.`;
          contactosSvc.buscarPorTelefono(telefono, 'sofia')
            .then(ct => contactosSvc.upsertContacto({ agente: 'sofia', tipo: ct?.tipo || 'proveedor', nombre_completo: ct?.nombre_completo || quien, telefono, resumen_interaccion: resumen, canal: 'whatsapp' }))
            .catch(e => console.error('[sofiaOperacion] Error registrando desempeño en Base de Datos:', e.message));
        }
      }
    }

    // Checklist de control de calidad antes de cargar: SOFIA marca cada punto cuando el proveedor manda la evidencia
    const ck = json(respuesta, 'CHECKLIST_CARGA');
    if (ck && colocaciones.CHECKLIST.some(i => i.clave === ck.item)) {
      const c = servicioActivo();
      if (c) {
        colocaciones.marcarChecklist(c.folio, ck.item, ck.detalle);
        const est = colocaciones.estadoChecklist(colocaciones.obtener(c.folio));
        const item = est.find(i => i.clave === ck.item);
        feed({ tipo: 'CHECKLIST', mensaje: `Folio ${c.folio}: ${quien} mandó ${item.label.toLowerCase()} (${est.filter(i => i.recibido).length}/${est.length} del checklist)` });
        if (est.every(i => i.recibido)) push({ title: `Checklist completo — folio ${c.folio}`, body: `${quien} mandó todas las evidencias de la unidad. Ya puedes autorizar la carga.`, tag: 'checklist-' + c.folio, url: '/colocaciones.html', tipo: 'CHECKLIST' });
      }
    }

    // Datos del operador y la unidad — se guardan solo para el equipo, nunca se repiten
    const op = json(respuesta, 'OPERADOR_UNIDAD');
    if (op && (op.operador || op.placas || op.telefono)) {
      const c = servicioActivo();
      if (c) {
        colocaciones.guardarOperador(c.folio, { nombre: op.operador, placas: op.placas, telefono: op.telefono });
        feed({ tipo: 'SEGUIMIENTO_UNIDAD', mensaje: `Folio ${c.folio}: ${quien} registró los datos del operador y la unidad (visibles en Colocaciones)` });
      }
    }

    const df = json(respuesta, 'DISPONIBILIDAD_FUTURA');
    if (df) {
      const d = colocaciones.agregarDisponibilidad({ telefono, nombre, fecha: df.fecha, ruta: df.ruta, unidad: df.unidad, detalle: df.detalle });
      if (d) {
        feed({ tipo: 'DISPONIBILIDAD_FUTURA', mensaje: `${quien} tendrá unidad disponible${d.fecha ? ' el ' + textoFecha(d.fecha) : ' próximamente (sin fecha confirmada)'}${d.ruta ? ' (' + d.ruta + ')' : ''} — ${d.fecha ? 'SOFIA le escribirá ese día para confirmar' : 'el equipo le dará seguimiento'}`, metadata: { id: d.id } });
        avisoPlannerDisponibilidad.avisarPlanner(d).catch(e => console.error('[sofiaOperacion] Error avisando a planner:', e.message));
      }
    }

    // Un proveedor ofrece una ruta por su cuenta (con o sin orden activa con
    // él) — a diferencia del reporte de 2 veces al día, este correo sale de
    // inmediato. Pedido explícito del usuario (01-oct-2026).
    const dr = json(respuesta, 'DISPONIBILIDAD_RUTA');
    if (dr && dr.ruta) {
      // Pedido explícito del usuario (27-oct-2026): antes esto SOLO se
      // emailaba y se perdía — ahora también queda guardado en el mismo
      // store de disponibilidades (colocaciones.agregarDisponibilidad), para
      // que el dashboard de disponibilidad por ruta tenga datos reales en
      // vez de depender de que alguien lea el correo a tiempo.
      const d = colocaciones.agregarDisponibilidad({ telefono, nombre: quien, fecha: dr.fecha === 'hoy' ? '' : dr.fecha, ruta: dr.ruta, unidad: dr.unidad, detalle: null });
      feed({ tipo: 'DISPONIBILIDAD_FUTURA', mensaje: `${quien} ofrece ruta ${dr.ruta}${dr.fecha && dr.fecha !== 'hoy' ? ' el ' + textoFecha(dr.fecha) : ' (hoy)'}${dr.unidad ? ' — ' + dr.unidad : ''} — se avisó al equipo por correo y ya está en el dashboard de disponibilidad`, metadata: { id: d?.id } });
      if (d) avisoPlannerDisponibilidad.avisarPlanner(d).catch(e => console.error('[sofiaOperacion] Error avisando a planner:', e.message));
      notifier.notificarDisponibilidadRuta({ nombre: quien, telefono, ruta: dr.ruta, unidad: dr.unidad, fecha: dr.fecha })
        .catch(e => console.error('[sofiaOperacion] Error avisando disponibilidad de ruta:', e.message));
    }

    const tf = json(respuesta, 'TARIFA_MENCIONADA');
    if (tf) {
      const k = colocaciones.tel10(telefono);
      if (Date.now() - (_ultimoAvisoTarifa.get(k) || 0) > 15 * 60 * 1000) {
        _ultimoAvisoTarifa.set(k, Date.now());
        const detalle = String(tf.resumen || 'sin detalle').replace(/\s+/g, ' ').slice(0, 220);
        feed({ tipo: 'TARIFA_MENCIONADA', mensaje: `${quien} tocó el tema de tarifa: ${detalle} — SOFIA no negocia por ahora, se lo avisó al equipo` });
        push({ title: `Tema de tarifa — ${quien}`, body: detalle, tag: 'tarifa-' + k, url: '/actividad.html', tipo: 'TARIFA_MENCIONADA' });
        notifier.notificarAlerta({ title: `SOFIA — ${quien} tocó el tema de tarifa`, body: `${detalle}\n\nSOFIA le respondió que lo consultará con el equipo y no negoció nada. Revísalo cuando puedas.`, tipo: 'TARIFA_MENCIONADA' }).catch(e => console.error('[sofiaOperacion] Error avisando tarifa mencionada:', e.message));
      }
    }

    const rv = json(respuesta, 'REVISION_PENDIENTE');
    if (rv) {
      const c = colocaciones.todas().find(x => x.estado === 'buscando' && x.proveedores[colocaciones.tel10(telefono)]);
      if (c) {
        const p = c.proveedores[colocaciones.tel10(telefono)];
        if (!['acepto', 'rechazo'].includes(p.estado)) {
          p.marcoRevisando = new Date().toISOString();
          delete p.seguimientoRevisionEn;
          colocaciones.guardarCambios();
          feed({ tipo: 'OFERTA', mensaje: `Folio ${c.folio}: ${quien} va a checar disponibilidad — SOFIA le pregunta en un rato` });
        }
      }
    }

    const rp = json(respuesta, 'RECLAMO_PAGO');
    if (rp) escalarReclamoPago({ telefono, nombre, resumen: rp.resumen });

    // Negociación proactiva de flota propia — pedido explícito del usuario
    // (27-nov-2026): cuando un proveedor que dijo "no tengo unidades" resulta
    // que sí tiene flota propia, se guarda cuántas unidades maneja (solo
    // informativo por ahora) y, si además ya dio los días de la semana en
    // que se libera, se guarda el patrón semanal y se avisa a los 4 planners
    // de una vez — más el recordatorio recurrente cada día que le toque
    // (ver recordatorioFlotaNegociada.js).
    const fp = json(respuesta, 'FLOTA_PROVEEDOR');
    if (fp && fp.total_unidades != null) {
      feed({ tipo: 'FLOTA_PROVEEDOR', mensaje: `${quien} dice que maneja ${fp.total_unidades} unidad(es) propias — SOFIA está negociando que libere alguna para nuestros clientes` });
      // FASE 1 — también queda en el perfil operativo estructurado del
      // proveedor (contactos.js), no solo en el flujo de negociación puntual.
      // Si el número todavía no está autorizado en Base de Datos, se guarda
      // como prospecto en vez de perderse (ver prospectosProveedor.js).
      prospectosProveedor.registrarOActualizar(telefono, 'sofia', quien, { flota_total: fp.total_unidades }, { confianza: 'declarado', fuente: 'Conversación WhatsApp — "no tengo unidades" → negociación de flota' })
        .catch(e => console.error('[sofiaOperacion] Error actualizando perfil operativo (flota_total):', e.message));
    }

    // FASE 1 (pedido explícito del usuario, 01-dic-2026) — generalización de
    // la extracción: cualquier dato de flota/capacidad/rutas/tarifas que el
    // proveedor mencione en CUALQUIER conversación, no solo en el flujo de
    // "no tengo unidades". Ver sofia-prompt.js, sección "Perfil operativo del
    // proveedor" y contactos.actualizarPerfilOperativo (merge con metadatos
    // de confianza, nunca degrada un dato confirmado, nunca pierde historial).
    const pp = json(respuesta, 'PERFIL_PROVEEDOR_ACTUALIZADO');
    if (pp && typeof pp === 'object') {
      prospectosProveedor.registrarOActualizar(telefono, 'sofia', quien, pp, { confianza: 'declarado', fuente: 'Conversación WhatsApp con el proveedor' })
        .then(r => {
          if (r.tipo === 'contacto') feed({ tipo: 'PERFIL_PROVEEDOR', mensaje: `${quien} actualizó datos de su operación (flota/capacidad/rutas/tarifas) — ya quedó en su perfil` });
          else feed({ tipo: 'PERFIL_PROVEEDOR', mensaje: `${quien} (número aún no registrado en Base de Datos) dio datos de su operación — quedaron guardados como prospecto pendiente de vincular` });
        })
        .catch(e => console.error('[sofiaOperacion] Error actualizando perfil operativo:', e.message));
    }

    const lu = json(respuesta, 'LIBERACION_UNIDADES');
    if (lu && Array.isArray(lu.dias) && lu.dias.length) {
      const f = colocaciones.registrarFlota({ telefono, nombre: quien, total_unidades: fp?.total_unidades, dias: lu.dias, notas: lu.notas });
      if (f) {
        feed({ tipo: 'FLOTA_PROVEEDOR', mensaje: `${quien} libera unidad(es) propias los días: ${f.dias.join(', ')}${f.total_unidades != null ? ` (${f.total_unidades} unidad(es) en total)` : ''} — se avisó a los 4 planners`, metadata: { id: f.id } });
        if (!f.avisoInmediatoEn) {
          colocaciones.marcarAvisoFlotaInmediato(f.id);
          avisoPlannerDisponibilidad.avisarTodosLosPlanners(f).catch(e => console.error('[sofiaOperacion] Error avisando a planners (flota negociada):', e.message));
        }
      }
    }

    const sg = json(respuesta, 'SUGERENCIA_PROVEEDOR');
    if (sg) {
      const s = colocaciones.agregarSugerencia({ telefono, nombre, tipo: sg.tipo, valor: sg.valor });
      if (s) feed({ tipo: 'SUGERENCIA', mensaje: `${quien} sugiere ${{ ruta_agregar: 'agregar la ruta', ruta_quitar: 'quitar la ruta', unidad_agregar: 'agregar el tipo de unidad' }[s.tipo]} "${s.valor}" — pendiente de tu aprobación en Base de Datos` });
    }
  } catch (e) { console.error('[sofiaOperacion] Error procesando señales:', e.message); }
}

// ── Reclamos de pago: SOFIA no responde nada de fondo — escala a Administración ──
const RECLAMO_A = ['manuel', 'rafael']; // claves en backend/data/staff-contacts.json
const _ultimoReclamo = new Map();       // teléfono → ts (evita avisar 5 veces por 5 mensajes seguidos)
const contactosSvc = require('./contactos');
const prospectosProveedor = require('./prospectosProveedor');
function escalarReclamoPago({ telefono, nombre, resumen }) {
  const k = colocaciones.tel10(telefono);
  if (Date.now() - (_ultimoReclamo.get(k) || 0) < 15 * 60 * 1000) return; // ya avisado hace poco
  _ultimoReclamo.set(k, Date.now());
  const quien = nombre || 'Un proveedor';
  const detalle = String(resumen || 'sin detalle').replace(/\s+/g, ' ').slice(0, 220);

  feed({ tipo: 'RECLAMO_PAGO', mensaje: `${quien} reclama un pago: ${detalle}`, metadata: { proveedor: quien } });
  push({ title: `Reclamo de pago — ${quien}`, body: detalle, tag: 'reclamo-pago-' + k, url: '/actividad.html', tipo: 'RECLAMO_PAGO', urgente: true });
  whatsappProactivo.avisarReclamoPago('sofia', RECLAMO_A, quien, detalle)
    .catch(e => console.error('[sofiaOperacion] Error avisando reclamo de pago:', e.message));
  contactosSvc.buscarPorTelefono(telefono, 'sofia').then(c => c && contactosSvc.upsertContacto({ agente: 'sofia', tipo: c.tipo, nombre_completo: c.nombre_completo, telefono: c.telefono, resumen_interaccion: `Reclamo de pago: ${detalle} — escalado a Manuel y Rafael`, canal: 'whatsapp' }))
    .catch(() => {});
}

// ── Disponibilidades prometidas: recordatorio 1 día antes y el día de la fecha ──
// Pedido explícito del usuario (30-sep-2026): a los proveedores que prometieron
// unidad para una fecha, SOFIA les da seguimiento dos veces — la víspera y el
// propio día — usando la misma plantilla de seguimiento (su texto ya es neutro,
// sirve igual preguntando "¿sigue en pie?" un día antes o el mismo día).
function textoFecha(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d, 12)));
}
const primerNombre = n => String(n || '').trim().split(/\s+/)[0].toLowerCase().replace(/^./, c => c.toUpperCase());

// Devuelve true solo si el mensaje salió de verdad — false si se omitió por
// cualquier motivo (candado de 1 contacto/día, pausa, límite diario, sin
// plantilla). El llamador usa esto para decidir si de verdad puede marcar
// la promesa como "ya recordada" o si debe dejarla pendiente para
// reintentar — antes se marcaba "recordada" sin importar si el mensaje
// salió, así que un día donde el proveedor ya había recibido otro mensaje
// proactivo (por cualquier otro motivo) se daba por avisado sin estarlo.
// Devuelve { enviado, reintentable }. `reintentable` distingue dos tipos de
// "no se mandó": un motivo CONOCIDO y limpio (pausado/tope diario/ya
// contactado hoy/baneado — ahí sí es seguro reintentar en el siguiente
// chequeo, de verdad no salió nada) vs una EXCEPCIÓN (timeout, error de red
// con Kapso, respuesta rara) — ahí NO se sabe si el mensaje de verdad salió
// o no, así que no se reintenta.
//
// BUG REAL encontrado 05-nov-2026 (reportado por el usuario en caliente: a
// un proveedor se le mandó el mismo recordatorio de disponibilidad decenas
// de veces en minutos, uno por cada chequeo de 60s): antes, CUALQUIER falla
// —incluida una excepción no identificada— dejaba `enviado=false` sin marcar
// nada, así que la promesa seguía "pendiente" para siempre y el siguiente
// chequeo volvía a intentar mandar la plantilla de verdad. Si la causa real
// de la excepción era que el mensaje SÍ había salido por Kapso pero la
// confirmación HTTP falló (timeout, respuesta no-JSON, etc.), esto
// producía un reenvío real en cada pasada, sin límite, hasta que alguien
// se diera cuenta y pausara al agente a mano.
async function enviarRecordatorioDisponibilidad(d, { previa }) {
  const fechaTxt = textoFecha(d.fecha);
  let enviado = false;
  let reintentable = true;
  try {
    const r = await whatsappProactivo.enviarSeguimientoDisponibilidad(primerNombre(d.nombre), d.telefono, fechaTxt, d.ruta);
    enviado = !!r && !['ya_contactado_hoy', 'rate_limited', 'paused', 'baneado'].includes(r.status);
    if (!enviado) {
      const motivo = !r ? 'sin plantilla configurada' : r.status === 'ya_contactado_hoy' ? 'ya se le había escrito hoy por otro motivo' : r.status === 'rate_limited' ? 'tope diario de envíos alcanzado' : r.status === 'baneado' ? 'número baneado' : 'SOFIA está pausada';
      // Alerta deduplicada — el "no se pudo avisar" ES "urgente", y urgente
      // manda correo (server-lite.js sendPush). Antes se mandaba un correo
      // nuevo en CADA intento fallido (uno cada 5 min con el freno ya
      // puesto) — bug real reportado por el usuario el 09-nov-2026 con el
      // caso de Oscar: una bandeja llena de correos idénticos e inútiles.
      // Ahora solo se manda una vez cada 30 min por promesa como máximo.
      const yaAvisadoHaceRato = d.ultimaAlertaFalloEn && (Date.now() - new Date(d.ultimaAlertaFalloEn).getTime()) < 30 * 60 * 1000;
      if (!yaAvisadoHaceRato) {
        colocaciones.actualizarDisponibilidad(d.id, { ultimaAlertaFalloEn: new Date().toISOString() });
        push({ title: `${previa ? 'Mañana' : 'Hoy'} ${d.nombre || 'un proveedor'} prometió unidad — no se pudo avisar`, body: `Motivo: ${motivo}. Se reintenta en el próximo chequeo${d.ruta ? ' (' + d.ruta + ')' : ''}.`, tag: 'disp-' + d.id + (previa ? '-previa' : ''), url: '/colocaciones.html', tipo: 'DISPONIBILIDAD', urgente: true });
      }
    }
  } catch (e) {
    // No se sabe si salió o no — NUNCA reintentar a ciegas aquí, ver nota arriba.
    console.error('[sofiaOperacion] Error en seguimiento de disponibilidad (NO se reintenta — no se sabe si ya salió):', e.message);
    reintentable = false;
    push({ title: `Error mandando recordatorio de disponibilidad a ${d.nombre || 'un proveedor'}`, body: `${e.message} — revisar manualmente si de verdad llegó (no se va a reintentar solo).`, tag: 'disp-error-' + d.id, url: '/colocaciones.html', tipo: 'DISPONIBILIDAD', urgente: true });
  }
  if (enviado) {
    feed({ tipo: 'DISPONIBILIDAD_FUTURA', mensaje: `${previa ? 'Un día antes' : 'Hoy es el día'}: SOFIA le escribió a ${d.nombre || 'un proveedor'} para confirmar la unidad prometida del ${fechaTxt}${d.ruta ? ' (' + d.ruta + ')' : ''}` });
    push({ title: `${previa ? 'Mañana tienes' : 'Hoy tienes'} unidad prometida — ${d.nombre || 'proveedor'}`, body: `${d.nombre || 'Un proveedor'} dijo que ${previa ? 'mañana' : 'hoy'} tendría unidad${d.ruta ? ' ' + d.ruta : ''}${d.unidad ? ' (' + d.unidad + ')' : ''}. SOFIA le pidió confirmar.`, tag: 'disp-' + (previa ? 'previa-' : 'hoy-') + d.id, url: '/colocaciones.html', tipo: 'DISPONIBILIDAD' });
  }
  return { enviado, reintentable };
}

// Días de gracia tras la fecha prometida antes de darla por vencida sin
// avisar — cubre el caso real de que la fecha caiga en un día en que SOFIA
// no contacta a nadie (ej. domingo, ver horarioContacto.js DIAS): antes de
// este arreglo, si "hoy" nunca coincidía con un día de contacto permitido,
// la promesa pasaba directo de "pendiente" a "vencida" al día siguiente SIN
// que nadie se enterara nunca. Con el margen, sigue intentando los días
// siguientes hasta lograrlo o hasta agotar el margen.
const GRACIA_DIAS_VENCIMIENTO = 2;

// Candado de re-entrada — tick() corre cada 60s sin esperar a que el chequeo
// anterior termine (setInterval normal, no awaited). Antes tickDisponibilidades
// era síncrona en la práctica (el envío era fire-and-forget, sin await), así
// que terminaba casi al instante y esto nunca importaba. Al arreglar el bug
// de "se marca recordada aunque el mensaje no haya salido" (03-nov-2026) se
// volvió una función que de verdad espera cada envío uno por uno — si hay
// varias disponibilidades pendientes el mismo chequeo y la corrida tarda más
// de 60s, sin este candado una segunda pasada en paralelo vería las mismas
// promesas todavía como "pendiente" (el estado no se actualiza hasta que el
// envío de la primera pasada termina) y mandaría el mensaje DOS VECES a la
// misma persona.
let tickDisponibilidadesEnCurso = false;

async function tickDisponibilidades() {
  if (tickDisponibilidadesEnCurso) { console.warn('[sofiaOperacion] tickDisponibilidades ya estaba corriendo — se omite esta pasada para no duplicar envíos'); return; }
  tickDisponibilidadesEnCurso = true;
  try {
    await tickDisponibilidadesInterno();
  } finally {
    tickDisponibilidadesEnCurso = false;
  }
}

// Freno de seguridad estructural, independiente de la causa exacta del bug
// del 05-nov-2026 (ver nota en enviarRecordatorioDisponibilidad): pase lo
// que pase en el resto de la lógica, NINGUNA promesa puede intentar un
// recordatorio más de una vez cada 5 minutos. Con el tick cada 60s, esto
// bloquea de raíz cualquier bucle de reenvío real, incluso si apareciera
// otra causa distinta a la ya corregida.
const COOLDOWN_INTENTO_RECORDATORIO_MS = 5 * 60 * 1000;
function dentroDeCooldown(d) {
  return !!d.ultimoIntentoRecordatorioEn && (Date.now() - new Date(d.ultimoIntentoRecordatorioEn).getTime()) < COOLDOWN_INTENTO_RECORDATORIO_MS;
}

async function tickDisponibilidadesInterno() {
  const hoy = colocaciones.fechaMTY();
  const mañana = colocaciones.fechaMTY(Date.now() + 24 * 60 * 60 * 1000);
  for (const d of colocaciones.disponibilidades()) {
    // Antes solo se revisaba el vencimiento de las "pendiente" — una vez que
    // una pasaba a "recordada" (ya se le mandó el aviso del día) se dejaba de
    // chequear y se quedaba viva para siempre en el reporte. Ahora se vence
    // sin importar en cuál de los dos estados esté.
    if (!['pendiente', 'recordada'].includes(d.estado)) continue;
    if (dentroDeCooldown(d)) continue;
    if (d.fecha && d.fecha < hoy) {
      const diasPasados = Math.round((new Date(hoy + 'T00:00:00Z') - new Date(d.fecha + 'T00:00:00Z')) / 86400000);
      if (d.estado === 'pendiente' && diasPasados <= GRACIA_DIAS_VENCIMIENTO && horario.permitido(false)) {
        colocaciones.actualizarDisponibilidad(d.id, { ultimoIntentoRecordatorioEn: new Date().toISOString() });
        const { enviado, reintentable } = await enviarRecordatorioDisponibilidad(d, { previa: false });
        // Se marca como recordada si de verdad salió, O si falló por algo que
        // no es seguro reintentar (excepción — ver nota en la función). Solo
        // se deja "pendiente" de verdad cuando el motivo es limpio y conocido
        // (pausado/tope/baneado/ya contactado hoy).
        if (enviado || !reintentable) colocaciones.actualizarDisponibilidad(d.id, { estado: 'recordada', recordatorioEn: new Date().toISOString() });
        continue; // dentro del margen de gracia — se reintenta en el siguiente chequeo si no salió, no se vence todavía
      }
      colocaciones.actualizarDisponibilidad(d.id, { estado: 'vencida' });
      continue;
    }
    if (d.estado !== 'pendiente' || !d.fecha) continue; // ya se le recordó, o no hay fecha que vigilar — nada más que hacer

    if (d.fecha === mañana && !d.recordatorioPreviaEn && horario.permitido(false)) {
      colocaciones.actualizarDisponibilidad(d.id, { ultimoIntentoRecordatorioEn: new Date().toISOString() });
      const { enviado, reintentable } = await enviarRecordatorioDisponibilidad(d, { previa: true });
      if (enviado || !reintentable) colocaciones.actualizarDisponibilidad(d.id, { recordatorioPreviaEn: new Date().toISOString() });
      continue;
    }

    if (d.fecha !== hoy) continue;
    if (!horario.permitido(false)) continue; // dentro de horario de contacto
    colocaciones.actualizarDisponibilidad(d.id, { ultimoIntentoRecordatorioEn: new Date().toISOString() });
    const { enviado, reintentable } = await enviarRecordatorioDisponibilidad(d, { previa: false });
    if (enviado || !reintentable) colocaciones.actualizarDisponibilidad(d.id, { estado: 'recordada', recordatorioEn: new Date().toISOString() });
  }
}

// ── El equipo avisa que ya consiguió unidad por su cuenta ───────────────────
function detenerBusquedaPorEquipo(folio, quien) {
  const antes = colocaciones.obtener(folio);
  if (!antes) return { ok: false, motivo: 'no_existe' };
  if (antes.estado !== 'buscando') return { ok: false, motivo: 'no_estaba_buscando', estado: antes.estado };
  colocaciones.detenerBusqueda(folio, `${quien || 'el equipo'} avisó que ya consiguieron unidad`);
  feed({ tipo: 'BUSQUEDA_DETENIDA', mensaje: `Folio ${folio}: ${quien || 'el equipo'} avisó que ya consiguieron unidad por su cuenta — SOFIA dejó de contactar proveedores y no manda más plantillas para este folio` });
  // FASE 3 — libera cualquier reserva provisional de capacidad que hubiera
  // quedado pendiente para este folio (ningún proveedor fue confirmado
  // todavía, el folio seguía en "buscando").
  capacityCommitmentManager.liberarCapacidad({ folio, motivo: 'búsqueda detenida por el equipo' }).catch(e => console.error('[sofiaOperacion] Error liberando capacidad (Fase 3):', e.message));
  return { ok: true };
}

// ── Aprobación humana → SOFIA cierra ────────────────────────────────────────
async function aprobar(folio, { tel, manual, precio, aprobadoPor }) {
  const c = colocaciones.obtener(folio);
  if (!c) throw new Error('Folio no encontrado');
  if (c.estado === 'colocado') throw new Error('Este folio ya está colocado');
  const p = tel ? c.proveedores[colocaciones.tel10(tel)] : null;
  if (tel && !p) throw new Error('Ese proveedor no está en la búsqueda de este folio');
  const nombre = p?.nombre || String(manual || '').trim();
  if (!nombre) throw new Error('Indica el proveedor');

  // FASE 3 — promueve la reserva provisional (si la hubo, de cuando el
  // proveedor ofreció unidad en chat) a confirmada; si no había ninguna
  // (aprobación directa, sin pasar por una oferta), crea el compromiso
  // confirmado de una vez, respetando el mismo tope de capacidad declarada.
  // "No permitir sobreasignaciones": si de verdad no le queda capacidad
  // declarada, esto se detiene aquí — nunca cierra un folio de más.
  if (tel) {
    const promovidos = await capacityCommitmentManager.confirmarCapacidad(folio, tel);
    if (!promovidos.length) {
      const r = await capacityCommitmentManager.reservarCapacidad({ folio, proveedorTelefono: tel, fecha: c.fecha_carga, origen: c.origen, destino: c.destino, tipoUnidad: c.tipo_unidad, unidades: 1, estadoInicial: 'confirmado' });
      if (!r.ok) throw new Error(`No se puede asignar: ${nombre} ya tiene comprometida toda su capacidad declarada esta semana (${r.comprometidas}/${r.capacidadMaxima}). Revísalo manualmente antes de forzarlo.`);
    }
    // Las reservas PROVISIONALES de OTROS proveedores que también ofrecieron
    // para este folio ya no hacen falta — se liberan para que su capacidad
    // quede libre para otros folios. soloEstados:['reservado'] es crítico:
    // nunca debe tocar el compromiso 'confirmado' que se acaba de crear arriba.
    capacityCommitmentManager.liberarCapacidad({ folio, proveedorExcluir: tel, motivo: `folio colocado con ${nombre}`, soloEstados: ['reservado'] })
      .catch(e => console.error('[sofiaOperacion] Error liberando capacidad de otros proveedores (Fase 3):', e.message));
  }

  colocaciones.asignar(folio, { tel: tel || null, nombre, precio: precio ?? p?.oferta?.precio ?? null, aprobadoPor });
  const g = colocaciones.obtener(folio).ganador;
  feed({ tipo: 'PROVEEDOR_GANADOR', mensaje: `✅ Folio ${folio} COLOCADO con ${nombre}${g.precio ? ' a ' + pesos(g.precio) : ''} (aprobó ${aprobadoPor || 'el equipo'})`, metadata: { folio } });
  notifier.notificarAsignacion(folio, nombre, g.precio ? pesos(g.precio) : null).catch(() => {});
  let mensaje = false;
  if (tel && !agentPause.estaPausado('sofia')) {
    try {
      const r = await whatsappProactivo.enviarEstatusFolio('sofia', tel, nombre, folio, 'te asignamos este servicio. En breve te confirmamos los detalles de carga');
      mensaje = !!r;
    } catch (e) { console.error('[sofiaOperacion] Error avisando al ganador:', e.message); }
  }
  return { ok: true, folio, ganador: g, mensajeAlGanador: mensaje };
}

// ── El cliente le confirmó a MARÍA que sigue necesitando la unidad con urgencia ──
// Pedido explícito del usuario (06-oct-2026): si ya hay oferta recomendada,
// se cierra con ese proveedor automático, sin esperar aprobación humana (caso
// distinto al de colocaciones.html, donde sí la pide). Si todavía no hay
// ninguna oferta, se marca el folio urgente para que la escalera de contacto
// salte la ventana de horario normal y se avisa al equipo.
async function confirmarUrgentePorCliente(folio) {
  const f = String(folio || '').toUpperCase();
  const c = colocaciones.obtener(f);
  if (!c) return { ok: false, motivo: 'no_existe' };
  if (c.estado === 'colocado') return { ok: true, ya_colocado: true, ganador: c.ganador };

  const comp = colocaciones.comparativo(c);
  const top = comp.find(x => x.recomendado) || comp[0];
  if (top) {
    const r = await aprobar(f, { tel: top.tel, precio: top.precio, aprobadoPor: 'Cliente (confirmó urgencia por WhatsApp con MARÍA)' });
    feed({ tipo: 'URGENCIA_CLIENTE', mensaje: `Folio ${f}: el cliente confirmó que necesita la unidad ya — se cerró automático con ${top.nombre}` });
    return { ok: true, ...r };
  }

  colocaciones.marcarUrgente(f);
  feed({ tipo: 'URGENCIA_CLIENTE', mensaje: `Folio ${f} (${ruta(c)}): el cliente confirmó urgencia pero aún no hay ninguna oferta — se priorizó el folio` });
  push({ title: `🔴 Cliente urgente sin unidad — folio ${f}`, body: `${ruta(c)} · el cliente ya confirmó que la necesita ya. Revisa de cerca este folio.`, tag: 'urgente-' + f, url: '/colocaciones.html', tipo: 'URGENCIA_CLIENTE', urgente: true });
  return { ok: true, sin_oferta_aun: true };
}

// ── Tick cada minuto ────────────────────────────────────────────────────────
function fechaCargaDate(txt) {
  const m = String(txt || '').match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})(?:\D+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
  // Con hora en la cita (p. ej. "29/09/2026 20:00") se usa esa hora; sin hora, las 8:00. Hora de Monterrey (UTC-6).
  const hh = m[4] != null ? Number(m[4]) : 8, mm = m[5] != null ? Number(m[5]) : 0;
  const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[1]), hh + 6, mm));
  return isNaN(d) ? null : d;
}

function tickBusqueda(c) {
  if (minDesde(c.creada) > VIDA_MAX_H * 60) {
    colocaciones.cambiarEstado(c.folio, 'sin_unidad');
    feed({ tipo: 'SIN_UNIDAD', mensaje: `Folio ${c.folio} (${ruta(c)}): más de ${VIDA_MAX_H} h sin colocar — SOFIA dejó de buscar` });
    return;
  }
  const comp = colocaciones.comparativo(c);
  if (comp.length) { // hay ofertas: se deja de escalar y se espera la decisión humana
    if (!c.avisos.recordatorioAprobacion && minDesde(comp.map(f => c.proveedores[colocaciones.tel10(f.tel)].oferta.en).sort()[0]) > AVISO_OFERTA_MIN) {
      colocaciones.marcarAviso(c.folio, 'recordatorioAprobacion');
      push({ title: `⏰ Ofertas sin aprobar — folio ${c.folio}`, body: `${comp.length} oferta(s) esperando tu decisión`, tag: 'oferta-pend-' + c.folio, url: '/colocaciones.html', tipo: 'OFERTA', urgente: true });
    }
    return;
  }
  // Escalamiento por TIEMPO para clientes top5 — pedido explícito del usuario
  // (26-oct-2026): antes solo se avisaba al equipo cuando TODOS los
  // proveedores ya habían dicho que no (ver SIN_UNIDAD más abajo). Para un
  // top5 eso es tarde — si pasó SLA_URGENTE_MIN sin ninguna oferta, se avisa
  // YA, aunque todavía queden proveedores pendientes de contestar. Un solo
  // aviso por folio (c.avisos.escaladoUrgente).
  if (c.urgente && !c.avisos.escaladoUrgente && minDesde(c.creada) >= SLA_URGENTE_MIN) {
    colocaciones.marcarAviso(c.folio, 'escaladoUrgente');
    feed({ tipo: 'ESCALADO_URGENTE', mensaje: `🔴 Folio ${c.folio} (${ruta(c)}) — CLIENTE TOP 5: ${SLA_URGENTE_MIN} min sin ninguna oferta, sigue buscando sola pero el equipo ya debería estar al tanto` });
    push({ title: '🔴 Cliente top 5 sin unidad todavía', body: `Folio ${c.folio} · ${ruta(c)} · ${SLA_URGENTE_MIN} min sin oferta — revísalo`, tag: 'escalado-urgente-' + c.folio, url: '/colocaciones.html', tipo: 'ESCALADO_URGENTE', urgente: true });
    notifier.notificarAlerta({ title: `SOFIA — Cliente top 5 sin unidad (folio ${c.folio})`, body: `${c.empresa || 'Cliente top5'} — ${ruta(c)} — lleva ${SLA_URGENTE_MIN} minutos sin ninguna oferta de proveedor.`, tipo: 'ESCALADO_URGENTE' }).catch(() => {});
  }
  if (!horario.permitido(c.urgente)) return;

  const provs = Object.values(c.proveedores);
  for (const p of provs) {
    // Dijo "déjame reviso" — un solo seguimiento amable, en vez del recordatorio genérico
    if (p.marcoRevisando && !p.seguimientoRevisionEn && !['acepto', 'rechazo'].includes(p.estado) && minDesde(p.marcoRevisando) >= REVISION_MIN) {
      p.seguimientoRevisionEn = new Date().toISOString(); colocaciones.guardarCambios();
      whatsappProactivo.enviarSeguimientoRevision(p.nombre, p.tel, ruta(c)).catch(e => console.error('[sofiaOperacion] Error en seguimiento de revisión:', e.message));
      feed({ tipo: 'OFERTA', mensaje: `Folio ${c.folio}: SOFIA le preguntó a ${p.nombre} si ya encontró algo` });
      continue;
    }
    if (p.estado !== 'esperando') continue;
    const edad = minDesde(p.contactadoEn);
    // Cliente urgente (top5): se da por "sin respuesta" y se manda el
    // recordatorio en la mitad del tiempo — pedido explícito del usuario
    // (26-oct-2026), sin dejarlo esperando igual que a un cliente estándar.
    const sinRespEsperado = c.urgente ? SIN_RESP_MIN / 2 : SIN_RESP_MIN;
    const recordEsperado = c.urgente ? RECORD_MIN / 2 : RECORD_MIN;
    if (edad >= sinRespEsperado) {
      p.estado = 'sin_respuesta'; colocaciones.guardarCambios();
      feed({ tipo: 'SIN_RESPUESTA', mensaje: `Folio ${c.folio}: ${p.nombre} no respondió` });
    } else if (p.marcoRevisando) {
      continue; // ya tiene su propio seguimiento amable — no se le manda el recordatorio genérico
    } else if (edad >= recordEsperado && !p.recordatorioEn) {
      p.recordatorioEn = new Date().toISOString(); colocaciones.guardarCambios();
      whatsappProactivo.preguntarDisponibilidad({ nombre: p.nombre, telefono: p.tel }, ordenDe(c)).catch(e => console.error('[sofiaOperacion] Error en recordatorio:', e.message));
      feed({ tipo: 'RECORDATORIO', mensaje: `Folio ${c.folio}: recordatorio único a ${p.nombre} (no había respondido)` });
    }
  }

  if (c.pendientes.length) {
    const ultimaOla = provs.filter(p => p.ola === c.ola);
    const nadieActivo = ultimaOla.length && ultimaOla.every(p => ['rechazo', 'sin_respuesta'].includes(p.estado));
    // Cliente urgente (top5): siguiente ola a la mitad del tiempo de espera —
    // pedido explícito del usuario (26-oct-2026), no esperar lo mismo que a
    // un cliente estándar.
    const esperaOla = c.urgente ? ESPERA_OLA_MIN / 2 : ESPERA_OLA_MIN;
    if (!c.ultimaOlaEn || nadieActivo || minDesde(c.ultimaOlaEn) >= esperaOla) lanzarOla(c.folio).catch(e => console.error('[sofiaOperacion] Error lanzando ola:', e.message));
  } else if (provs.length && provs.every(p => ['rechazo', 'sin_respuesta'].includes(p.estado))) {
    colocaciones.cambiarEstado(c.folio, 'sin_unidad');
    feed({ tipo: 'SIN_UNIDAD', mensaje: `Folio ${c.folio} (${ruta(c)}): ningún proveedor tiene unidad — revisar manualmente` });
    push({ title: '⚠️ Sin unidad disponible — SOFIA', body: `Folio ${c.folio} (${ruta(c)}): todos los proveedores contactados dijeron que no o no respondieron`, tag: 'sin-unidad', url: '/colocaciones.html', tipo: 'SIN_UNIDAD', urgente: true });
  }
}

// Chequeos por horario a lo largo del servicio. Cada uno sale UNA sola vez, por
// plantilla aprobada, solo en horario de contacto y solo si ese hito aún no
// se alcanza. Si no hay respuesta tras SEG_ESPERA_H, alerta al equipo.
const RUTA_H    = Number(process.env.SOFIA_SEG_RUTA_H || 5);      // horas después de cargar
const ENTREGA_H = Number(process.env.SOFIA_SEG_ENTREGA_H || 12);  // horas después de cargar
const H = 3600000;

function citaCarga(c) {
  return fechaCargaDate(c.fecha_carga) || new Date(new Date(c.colocadoEn).getTime() + SEG_HORAS * H);
}
function cuandoCargo(c) {
  const h = c.hitos?.cargado || c.hitos?.en_ruta;
  return h ? new Date(h.en).getTime() : null;
}
const CHEQUEOS = [
  { clave: 'previo',  hito: 'unidad_confirmada', etiqueta: 'confirmación de unidad y operador',
    cuando: c => Math.max(citaCarga(c).getTime() - 12 * H, new Date(c.colocadoEn).getTime() + H),
    texto: 'confirma por favor la unidad y el operador que va a cargar (nombre del operador, placas y su teléfono)' },
  { clave: 'evidencias', hito: 'cargado', etiqueta: 'evidencias de la unidad (checklist de carga)',
    omitir: c => colocaciones.checklistCompleto(c),
    cuando: c => citaCarga(c).getTime() - 3 * H,
    texto: 'cuando llegue la unidad a carga mándame por aquí las fotos o video de la unidad, el video de las llantas, la foto del GPS activo, el equipo de seguridad del operador y la bitácora de mantenimiento' },
  { clave: 'carga',   hito: 'cargado', etiqueta: 'llegada y salida de carga',
    cuando: c => citaCarga(c).getTime() + 2 * H,
    texto: 'confirma por favor si la unidad ya llegó a carga y ya salió' },
  { clave: 'ruta',    hito: 'llego_destino', etiqueta: 'avance en ruta',
    cuando: c => (cuandoCargo(c) == null ? null : cuandoCargo(c) + RUTA_H * H),
    texto: 'cuéntame por favor cómo va la unidad en ruta y a qué hora estima llegar' },
  { clave: 'entrega', hito: 'entregado', etiqueta: 'entrega y evidencia',
    cuando: c => (cuandoCargo(c) == null ? null : cuandoCargo(c) + ENTREGA_H * H),
    texto: 'confirma por favor si ya entregó y mándame la foto del acuse de entrega' },
];

function tickSeguimiento(c) {
  if (!c.ganador?.tel) return;
  if (colocaciones.hitoAlcanzado(c, 'entregado')) return;
  const ahora = Date.now();
  for (const k of CHEQUEOS) {
    if (colocaciones.hitoAlcanzado(c, k.hito) || (k.omitir && k.omitir(c))) continue;
    const enviado = c.chequeos?.[k.clave];
    if (!enviado) {
      const cuando = k.cuando(c);
      if (cuando == null || ahora < cuando || !horario.permitido(false)) continue;
      colocaciones.marcarChequeo(c.folio, k.clave);
      whatsappProactivo.enviarEstatusFolio('sofia', c.ganador.tel, c.ganador.nombre, c.folio, k.texto)
        .catch(e => console.error('[sofiaOperacion] Error en seguimiento:', e.message));
      feed({ tipo: 'SEGUIMIENTO_UNIDAD', mensaje: `Folio ${c.folio}: SOFIA le pidió a ${c.ganador.nombre} ${k.etiqueta}` });
      break; // un chequeo por servicio por ciclo
    } else if (!c.alertasSeg?.[k.clave] && minDesde(enviado) > SEG_ESPERA_H * 60) {
      colocaciones.marcarAlertaSeg(c.folio, k.clave);
      feed({ tipo: 'SEGUIMIENTO_UNIDAD', mensaje: `Folio ${c.folio}: ${c.ganador.nombre} no ha confirmado ${k.etiqueta}` });
      push({ title: `Sin confirmar — folio ${c.folio}`, body: `${c.ganador.nombre} no respondió: ${k.etiqueta}. Revísalo.`, tag: 'seg-' + c.folio + k.clave, url: '/colocaciones.html', tipo: 'SEGUIMIENTO', urgente: true });
    }
  }
}

// Aviso urgente si se acerca la hora de carga y el checklist sigue incompleto
function tickChecklist(c) {
  if (c.estado !== 'colocado' || colocaciones.hitoAlcanzado(c, 'cargado') || colocaciones.checklistCompleto(c)) return;
  const cita = citaCarga(c).getTime();
  const faltan = colocaciones.estadoChecklist(c).filter(i => !i.recibido);
  for (const [clave, umbral, texto] of [['ckl2h', cita - 2 * H, 'faltan menos de 2 horas para la carga'], ['cklHora', cita, 'ya es la hora de la carga']]) {
    if (Date.now() < umbral || c.alertasSeg?.[clave]) continue;
    colocaciones.marcarAlertaSeg(c.folio, clave);
    feed({ tipo: 'CHECKLIST', mensaje: `Folio ${c.folio}: ${texto} y faltan ${faltan.length} punto(s) del checklist: ${faltan.map(i => i.clave).join(', ')}` });
    push({ title: `Checklist incompleto — folio ${c.folio}`, body: `${texto}. Faltan: ${faltan.map(i => i.label).join('; ')}.`, tag: 'ckl-' + c.folio + clave, url: '/colocaciones.html', tipo: 'CHECKLIST', urgente: true });
  }
}

// Texto para la instrucción de SOFIA cuando habla con el proveedor de un servicio ya colocado
function bloqueChecklist(telefono) {
  const c = colocaciones.todas().filter(x => x.estado === 'colocado' && x.ganador && colocaciones.tel10(x.ganador.tel) === colocaciones.tel10(telefono) && !colocaciones.hitoAlcanzado(x, 'cargado'))
    .sort((a, b) => new Date(b.colocadoEn) - new Date(a.colocadoEn))[0];
  if (!c) return '';
  const est = colocaciones.estadoChecklist(c);
  return `\n\n---\n## CHECKLIST DE CARGA DEL FOLIO ${c.folio} (estado actual)\nYa recibidos: ${est.filter(i => i.recibido).map(i => i.clave).join(', ') || 'ninguno'}.\nPendientes: ${est.filter(i => !i.recibido).map(i => `${i.clave} (${i.label})`).join('; ') || 'ninguno — completo'}.\nPide solo lo pendiente. Marca cada punto con la señal CHECKLIST_CARGA únicamente cuando el proveedor u operador ya mandó esa evidencia real.\n---\n`;
}

// Texto para la instrucción de SOFIA con TODAS las búsquedas activas (folios en
// estado "buscando"), sin importar si a ESTE proveedor ya se le contactó o no.
// Pedido explícito del usuario (30-oct-2026): si un proveedor escribe de
// vuelta preguntando por una ruta ("¿sale de Monterrey? ¿para cuándo? ¿cuántas
// toneladas?") y esa ruta coincide con una búsqueda activa, SOFIA tiene que
// contestar con los datos reales de una vez — nunca actuar como si no supiera
// nada y volver a preguntar ruta/fecha/toneladas, aunque ese proveedor en
// particular no haya sido uno de los contactados en la escalera de esa orden.
function bloqueBusquedasAbiertas() {
  // Órdenes reales (con folio, escalera, SLA) ya en colocaciones.
  const abiertas = colocaciones.abiertas();
  const filasFolio = abiertas.map(c =>
    `- Folio ${c.folio}: ${ruta(c)}, unidad ${c.tipo_unidad || 'caja seca'}, salida ${c.fecha_carga || 'por confirmar'}` +
    `${c.peso_toneladas ? `, ${c.peso_toneladas} ton` : ''}${c.tipo_carga || c.descripcion_carga ? `, carga: ${c.tipo_carga || c.descripcion_carga}` : ''}${c.urgente ? ' 🔴 URGENTE' : ''}`
  );
  // Difusiones ad-hoc por ruta (sin folio real, pedidas por el equipo por
  // WhatsApp — "necesito difusión para la ruta X-Y") — mismo criterio,
  // vigentes 72h (ver difusionGeneral.js).
  let filasRuta = [];
  try {
    filasRuta = difusionGeneral.difusionesRutaActivas().map(d =>
      `- Sondeo de disponibilidad (sin folio): ${d.origen} → ${d.destino}${d.fecha ? `, salida ${d.fecha}` : ''}, unidad ${d.tipo_unidad || 'caja seca'}${d.tipo_carga ? `, carga: ${d.tipo_carga}` : ''}${d.cliente ? ` [USO INTERNO, NO DECIRLO AL PROVEEDOR — cliente: ${d.cliente}]` : ''}`
    );
  } catch (e) { console.error('[sofiaOperacion] Error leyendo difusiones por ruta:', e.message); }

  const filas = [...filasFolio, ...filasRuta];
  if (!filas.length) return '';
  return `\n\n---\n## BÚSQUEDAS ACTIVAS DE UNIDAD AHORITA (cualquier proveedor puede preguntar por cualquiera de estas)\n${filas.join('\n')}\n` +
    `Si quien te escribe pregunta por una ruta, fecha, tipo de unidad o carga que coincida con alguna de estas — aunque no sea uno de los proveedores que ya contactaste para ese folio o difusión — respóndele directo con el dato real que SÍ aparece arriba (ej. si dice "salida 2026-10-31" y te preguntan cuándo sale, contesta con esa fecha). ` +
    `NUNCA le preguntes algo que ya está en esta lista. ` +
    `CRÍTICO — NUNCA inventes ni completes un dato que NO aparece en esta lista (ej. toneladas, peso, dirección exacta, hora exacta): si no está escrito arriba, no lo tienes — dile que no lo tienes confirmado todavía y que lo checas con el equipo, jamás des un número o dato que no viene literal en esta lista. ` +
    `CRÍTICO — el "cliente" marcado como USO INTERNO es solo para que tú sepas de qué servicio se trata (prioridad, calidad) — JAMÁS se lo digas al proveedor que te escribe, ni aunque te pregunte directamente para quién es el servicio; contesta genérico ("un cliente nuestro") sin el nombre. ` +
    `Si dice que tiene disponibilidad para alguna, pídele precio; si tiene folio, avísaselo, si es un sondeo sin folio, dile que lo tomas en cuenta y lo conectas con el equipo.\n---\n`;
}

function tick() {
  if (agentPause.estaPausado('sofia')) return;
  tickDisponibilidades().catch(e => console.error('[sofiaOperacion] Error en disponibilidades:', e.message));
  for (const c of colocaciones.todas()) {
    try {
      if (c.estado === 'buscando') tickBusqueda(c);
      else if (c.estado === 'colocado') { tickSeguimiento(c); tickChecklist(c); }
    } catch (e) { console.error('[sofiaOperacion] Error en tick de', c.folio, e.message); }
  }
}

function iniciar({ sendPush: sp } = {}) {
  if (sp) sendPush = sp;
  setInterval(tick, 60 * 1000);
  console.log(`[sofiaOperacion] Activo — escalera de ${OLA_TAM}, horario ${horario.INICIO}:00–${horario.FIN}:00`);
}

module.exports = { detenerBusquedaPorEquipo, bloqueChecklist, bloqueBusquedasAbiertas, iniciar, iniciarBusqueda, lanzarOla, procesarSenales, ofertaPorLlamada, aprobar, confirmarUrgentePorCliente, tick };
