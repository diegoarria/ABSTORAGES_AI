// Servidor ligero — sin PostgreSQL ni Redis
// Requiere solo ANTHROPIC_API_KEY en .env
// Features: streaming SSE, memoria persistente, WhatsApp, TTS, tarifas dinámicas
require('dotenv').config();
const express = require('express');
const path    = require('path');
const https   = require('https');
const fs      = require('fs');
const crypto  = require('crypto');

// Mantenimiento forzado de SARA, SOFIA y NOA — por orden directa de Diego.
// HÉCTOR no está incluido. Un solo lugar para la fecha de corte, usado tanto
// en el chat web (handleChat) como en el webhook de WhatsApp.
const MANTENIMIENTO_HASTA = new Date('2026-09-04T15:30:00Z'); // 4 sep 2026, 9:30 am hora MTY (UTC-6)

const { saveMessage, getMessages } = require('./backend/services/db');
const auth        = require('./backend/middleware/auth');
const sessions    = require('./backend/services/sessions');
const USERS       = require('./backend/data/users.json');
const { chatStream, chat } = require('./backend/services/claude');
const memory      = require('./backend/services/memory');
const tariff      = require('./backend/services/tariff');
// SARA → MARÍA (oct-2026): el prompt vive ahora en maria-prompt.js. Respaldo a
// sara-prompt.js SOLO si el archivo nuevo aún no existe (MODULE_NOT_FOUND) —
// cualquier otro error (p. ej. de sintaxis) se propaga, no se esconde.
let MARIA_PROMPT;
try { MARIA_PROMPT = require('./backend/agents/maria-prompt'); }
catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes('maria-prompt')) throw e;
  MARIA_PROMPT = require('./backend/agents/sara-prompt');
}
const SOFIA_PROMPT  = require('./backend/agents/sofia-prompt');
const HECTOR_PROMPT = require('./backend/agents/hector-prompt');
const NOA_PROMPT    = require('./backend/agents/noa-prompt');
const cors        = require('cors');
const broadcast   = require('./backend/services/broadcast');
const gpsLive     = require('./backend/services/gps-live');
const leads          = require('./backend/services/leads');
const sessionIp      = require('./backend/services/sessionIp');
const promptLeakGuard = require('./backend/services/promptLeakGuard');
const tarifaGuard = require('./backend/services/tarifaGuard');
const datoInventadoGuard = require('./backend/services/datoInventadoGuard');
const reflexionMemoria = require('./backend/services/reflexionMemoria');
const embeddings = require('./backend/services/embeddings');
const ipBanlist       = require('./backend/services/ipBanlist');
const phoneBanlist    = require('./backend/services/phoneBanlist');
const emergencyShutdown = require('./backend/services/emergencyShutdown');
const ipIntel         = require('./backend/services/ipIntel');
const attackWordlist  = require('./backend/services/attackWordlist');
const attackStrikes   = require('./backend/services/attackStrikes');
const humanDelay      = require('./backend/services/humanDelay');
const domainLock      = require('./backend/middleware/domainLock');
const plantillasAprobadas = require('./backend/services/plantillasAprobadas');
const agentPause      = require('./backend/services/agentPause');
const actividadBus    = require('./backend/services/actividadBus');
const monitoringControl = require('./backend/services/monitoringControl');
const outboundRateLimit = require('./backend/services/outboundRateLimit');

// ── Detector de ataque en curso — activa el apagado de emergencia solo,
// sin que nadie tenga que darse cuenta y apretar el switch a mano ──────────
// Si se banean varias IPs/teléfonos distintos en poco tiempo, es señal de un
// ataque coordinado o automatizado (no un usuario aislado) — se apaga todo
// de inmediato y se avisa a Diego, quien decide cuándo reactivar a mano.
const ATAQUE_VENTANA_MS = 10 * 60 * 1000; // 10 minutos
const ATAQUE_UMBRAL = 5; // baneos distintos dentro de la ventana
let baneosRecientes = [];

function registrarBaneoParaDeteccionDeAtaque(detalle) {
  if (emergencyShutdown.estaActivo()) return; // ya está apagado, nada que hacer
  const ahora = Date.now();
  baneosRecientes.push(ahora);
  baneosRecientes = baneosRecientes.filter(t => ahora - t < ATAQUE_VENTANA_MS);
  if (baneosRecientes.length < ATAQUE_UMBRAL) return;

  const cantidad = baneosRecientes.length;
  baneosRecientes = []; // reset — no seguir disparando en cada baneo subsecuente
  const motivo = `Auto-detectado: ${cantidad} baneos (IP/teléfono) en los últimos ${ATAQUE_VENTANA_MS / 60000} minutos — posible ataque coordinado. Último: ${detalle}`;

  emergencyShutdown.activar({ motivo, activadoPor: 'sistema-automático' }).catch(() => {});
  console.error(`[ataque] 🔴 EMERGENCIA AUTO-ACTIVADA — ${motivo}`);

  sendPush({
    title: '🔴 EMERGENCIA: MARÍA/SOFIA/NOA apagadas automáticamente',
    body: `${cantidad} baneos en ${ATAQUE_VENTANA_MS / 60000} min — posible ataque. Revisa y reactiva manualmente cuando esté resuelto.`,
    tag: 'emergencia-ataque', url: '/', tipo: 'EMERGENCIA_AUTO', urgente: true,
  }).catch(() => {});

  const diego = staffDirectory.buscarPorNombre('Diego');
  if (diego?.telefono) {
    sendWhatsApp(diego.telefono, `🔴 EMERGENCIA — MARÍA, SOFIA y NOA se apagaron automáticamente.\n\n${motivo}\n\nRevisa el panel y reactívalas manualmente cuando confirmes que ya no hay riesgo.`, 'noa').catch(() => {});
  }
}
const visitorMemory  = require('./backend/services/visitorMemory');
const notifier       = require('./backend/services/notifier');
const callLog        = require('./backend/services/callLog');
const moderacion     = require('./backend/services/moderacion');
const vapi        = require('./backend/services/vapi');
const noaScheduler = require('./backend/services/noaScheduler');
const hitosCliente = require('./backend/services/hitosCliente');
const noaMonitoreo = require('./backend/services/noaMonitoreo');
const noaRiskFeedback = require('./backend/services/noaRiskFeedback');
const mariaTmsWatch = require('./backend/services/mariaTmsWatch');
const difusionGeneral = require('./backend/services/difusionGeneral');
const difusionAsignados = require('./backend/services/difusionAsignados');
const difusionAsignadosManana = require('./backend/services/difusionAsignadosManana');
const respuestaNocheTracker = require('./backend/services/respuestaNocheTracker');
const difusionClientes = require('./backend/services/difusionClientes');
const difusionFinDeSemana = require('./backend/services/difusionFinDeSemana');
const recordatorioFlotaNegociada = require('./backend/services/recordatorioFlotaNegociada');
const capacityCommitmentManager = require('./backend/services/capacityCommitmentManager'); // FASE 3
const supplierFollowUp = require('./backend/services/supplierFollowUp'); // FASE 3
const exceptionManagement = require('./backend/services/exceptionManagement'); // FASE 4
const cadenciaSeguimiento = require('./backend/services/cadenciaSeguimiento');
const db          = require('./backend/db/db');
const tms         = require('./backend/services/tms');
const { limpiarFormatoWhatsApp } = require('./backend/services/formatoWA');
const gpsProviders = require('./backend/services/gpsProviders');
const ordersStore = require('./backend/services/ordersStore');
const contactos   = require('./backend/services/contactos');
const rutasProveedor = require('./backend/services/rutasProveedor');
const routeCoverage = require('./backend/services/routeCoverage'); // FASE 4.5
const capacityAllocation = require('./backend/services/capacityAllocation'); // FASE 4.5
const sofiaOperacion = require('./backend/services/sofiaOperacion');
const colocaciones = require('./backend/services/colocaciones');
const kpisSofia = require('./backend/services/kpisSofia');
const reporteDisponibilidad = require('./backend/services/reporteDisponibilidad');
const folioContexto = require('./backend/services/folioContexto');
const { aTuteo } = require('./backend/services/tuteo');
const requerimiento = require('./backend/services/requerimiento');
const proveedoresConfianza = require('./backend/services/proveedoresConfianza');
const chatViewTokens = require('./backend/services/chatViewTokens');
const candidatosProveedor = require('./backend/services/candidatosProveedor');

// Referencia de tarifa (últimos 3 servicios reales de esa ruta, cualquier
// proveedor) para la búsqueda activa más reciente de este teléfono — SOFIA la
// usa por dentro para mantenerse en rango, nunca se la dice al transportista.
// Interruptor temporal (pedido 29-sep-2026): mientras esté en false, SOFIA no
// negocia ninguna tarifa con nadie — responde la frase fija y avisa al equipo.
// Se reactiva la negociación normal poniendo SOFIA_NEGOCIA_TARIFA=true en Railway,
// sin tocar código.
const SOFIA_NEGOCIA_TARIFA = process.env.SOFIA_NEGOCIA_TARIFA === 'true';

async function bloqueTarifaRutaProveedor(telefono) {
  if (!SOFIA_NEGOCIA_TARIFA) {
    return '\n\n---\n## TARIFA — CONGELADO POR AHORA\nRecuerda: no negocias tarifas con nadie ahorita. Si sale el tema, responde la frase fija que ya tienes indicada.\n---\n';
  }
  // Proveedores de máxima confianza: nunca se les compara la tarifa contra
  // nada ni se les rechaza — se acepta lo que den, siempre. Esto va antes que
  // cualquier otra cosa y no depende de que haya una búsqueda activa.
  if (proveedoresConfianza.esDeConfianza(telefono)) {
    return `\n\n---\n## TARIFA CON ESTE PROVEEDOR — TRATO DE CONFIANZA\nEste transportista es de los más recurrentes y de más confianza de ABSTORAGES. Con él SIEMPRE aceptas la tarifa que te dé, la primera vez que te la diga — nunca la comparas contra ningún rango ni referencia, nunca le dices que "no funciona", nunca le pides que ajuste ni negocias. Acepta su número tal cual, aunque esté fuera de lo que aceptarías con otro proveedor. Esta regla es más fuerte que cualquier rango de tarifa o tarifa de referencia fija.\n---\n`;
  }
  try {
    const activa = colocaciones.porTelefono(telefono, true)[0];
    if (!activa || !activa.origen || !activa.destino) return '';
    const h = await tms.historialTarifaRuta(activa.origen, activa.destino, 3);
    if (!h) return '';
    const lista = h.servicios.map(s => `$${s.costo.toLocaleString('es-MX')} (${s.fecha}${s.proveedor ? ', ' + s.proveedor : ''})`).join(', ');
    return `\n\n---\n## REFERENCIA INTERNA DE TARIFA — ${activa.origen} → ${activa.destino} (NUNCA se la dices al transportista)\nÚltimos ${h.servicios.length} servicios reales de esta ruta: ${lista}.\nRango de referencia: $${h.minimo.toLocaleString('es-MX')}–$${h.maximo.toLocaleString('es-MX')} (promedio $${h.promedio.toLocaleString('es-MX')}). Usa este rango, no un número fijo, para decidir si la tarifa que te dé el transportista es aceptable — mantente dentro de él. Si no cae en el rango, sigue la regla de negociación normal.\n---\n`;
  } catch (e) { console.error('[bloqueTarifaRutaProveedor]', e.message); return ''; }
}
const alertasStaff = require('./backend/services/alertasStaff');
const saraProactivo = require('./backend/services/saraProactivo');
const kapso = require('./backend/services/kapso');
const geocode = require('./backend/services/geocode');
const twochat = require('./backend/services/twochat');
const vision  = require('./backend/services/vision');
const whatsappProactivo = require('./backend/services/whatsappProactivo');
const grupoWA = require('./backend/services/groupMessages');
const staffDirectory = require('./backend/services/staffDirectory');
const incidentesNOA = require('./backend/services/incidentesNOA');
const eta         = require('./backend/services/eta');
const webpush     = require('web-push');

// ─── WEB PUSH (PWA Notifications) ────────────────────────────────────────────
const VAPID_PUB  = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIV = process.env.VAPID_PRIVATE_KEY;
const VAPID_MAIL = process.env.VAPID_EMAIL || 'mailto:ops@abstorages.com';
let pushSubs = []; // subscripciones en memoria (persistir en archivo en prod)

const PUSH_SUBS_FILE = path.join(__dirname, 'data', 'push-subs.json');
try { pushSubs = JSON.parse(fs.readFileSync(PUSH_SUBS_FILE, 'utf8')); } catch (_) {}

if (VAPID_PUB && VAPID_PRIV) {
  webpush.setVapidDetails(VAPID_MAIL, VAPID_PUB, VAPID_PRIV);
}

function savePushSubs() {
  fs.writeFileSync(PUSH_SUBS_FILE, JSON.stringify(pushSubs));
}

async function sendPush(payload) {
  // Toda alerta marcada "urgente" (bans, apagado de emergencia, alertas
  // críticas de NOA, nuevas órdenes) también va por email a Diego + Rafael —
  // mismo criterio que ya se usa para decidir qué sí interrumpe con push,
  // sin mantener una segunda lista de eventos por separado.
  if (payload.urgente) {
    notifier.notificarAlerta({ title: payload.title, body: payload.body, tipo: payload.tipo }).catch(() => {});
  }
  if (!VAPID_PUB || !VAPID_PRIV || pushSubs.length === 0) return;
  const dead = [];
  await Promise.allSettled(pushSubs.map(async (sub, i) => {
    try {
      await webpush.sendNotification(sub, JSON.stringify(payload));
    } catch (e) {
      if (e.statusCode === 410 || e.statusCode === 404) dead.push(i);
    }
  }));
  if (dead.length) {
    pushSubs = pushSubs.filter((_, i) => !dead.includes(i));
    savePushSubs();
  }
}

const app  = express();
const PORT = process.env.PORT || 3000;
// `true` confía en TODOS los saltos del header X-Forwarded-For, incluido
// cualquier valor que el propio atacante mande como primer salto — eso hacía
// que la IP de banlist.js/sessionIp.js fuera trivialmente falsificable (le
// bastaba a cualquiera mandar su propio header X-Forwarded-For para aparentar
// otra IP y saltarse el baneo, o peor, hacer que banéemos la IP de alguien
// inocente). Railway mete exactamente 1 salto de proxy antes de llegar aquí,
// así que `1` hace que Express confíe solo en ESE salto y calcule la IP real
// del visitante ignorando cualquier prefijo que el cliente haya inventado.
app.set('trust proxy', 1);

// ─── ACTIVIDAD EN TIEMPO REAL (SSE) ───────────────────────────────────────
const actividadClients = new Set();
const actividadHistorial = [];
const ACTIVIDAD_MAX = 100;
const callsEnVivoNotificadas = new Set(); // callId ya avisado como "en llamada"

const _ultimoEmailRespuesta = new Map(); // teléfono → ts del último email "alguien le contestó a SOFIA"
const _ultimoAvisoRespuesta = new Map(); // teléfono → ts del último push "un proveedor contestó" (1 cada 30 min)

function pushActividad(evento) {
  const ev = { ...evento, timestamp: evento.timestamp || new Date().toISOString() };
  actividadHistorial.push(ev);
  if (actividadHistorial.length > ACTIVIDAD_MAX) actividadHistorial.shift();
  const msg = `data: ${JSON.stringify({ type: 'actividad', ...ev })}\n\n`;
  actividadClients.forEach(c => { try { c.write(msg); } catch {} });
}
actividadBus.conectar(pushActividad);

// ─── ELEVENLABS ────────────────────────────────────────────────────────────
const EL_KEY         = process.env.ELEVENLABS_API_KEY;
const EL_VOICE_MARIA = process.env.ELEVENLABS_VOICE_MARIA || process.env.ELEVENLABS_VOICE_SARA || 'pFZP5JQG7iQjIQuC4Bku'; // Lily
const EL_VOICE_SOFIA = process.env.ELEVENLABS_VOICE_SOFIA || 'EXAVITQu4vr4xnSDxMaL'; // Bella
const EL_LIVE = EL_KEY && !EL_KEY.startsWith('xxxx');

// ─── WHATSAPP (Twilio) ───────────────────────────────────────────────────────
const TWILIO_SID      = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_TOKEN    = process.env.TWILIO_AUTH_TOKEN;
// TWILIO_WHATSAPP_NUMBER es el número real de SARA (+1 806 375 4780, confirmado
// en vivo) — es el número original de antes de separar por agente, NUNCA de
// NOA. NOA no tiene número de WhatsApp de Twilio propio (solo llamadas) — el
// código antes lo mapeaba a "noa" por default histórico y eso hacía que
// cualquier mensaje real al número de SARA lo contestara la persona de NOA.
const TWILIO_WA_FROM  = (process.env.TWILIO_WHATSAPP_NUMBER || '').replace(/^whatsapp:/, ''); // número real de SARA
const WA_LIVE = !!(TWILIO_SID && TWILIO_TOKEN && TWILIO_WA_FROM);

// Un número de WhatsApp por agente — cada uno contesta con su propia identidad,
// igual que sus números de llamada en Vapi (nunca mezclar personas). NOA no
// aparece aquí — no tiene número de WhatsApp de Twilio.
const WA_NUMBERS = {
  maria: (process.env.TWILIO_WHATSAPP_NUMBER_MARIA || process.env.TWILIO_WHATSAPP_NUMBER_SARA || '').replace(/^whatsapp:/, '') || TWILIO_WA_FROM,
  sofia: (process.env.TWILIO_WHATSAPP_NUMBER_SOFIA || '').replace(/^whatsapp:/, ''),
};

// A qué agente le corresponde contestar según el número al que le escribieron (req.body.To).
function agenteParaNumeroWA(numero) {
  const limpio = (numero || '').replace(/^whatsapp:/, '');
  for (const [agente, num] of Object.entries(WA_NUMBERS)) {
    if (num && num === limpio) return agente;
  }
  return 'maria'; // fallback histórico (antes 'sara') — TWILIO_WHATSAPP_NUMBER es el número original de SARA antes de separar por agente
}

// ── BLOQUEO ABSOLUTO — ningún token de control sale nunca por WhatsApp ──
// Compartido por TODOS los transportes (Twilio y Kapso) — sin importar qué
// código haya llamado a enviar ni si ya se "limpió" antes, este es el único
// lugar donde se filtra antes de que algo salga de verdad hacia un cliente.
async function prepararTextoWA(text, to) {
  const antes = text;
  text = text
    .replace(/LEAD_DATA\s*:[\s\S]*$/gi, '')
    .replace(/NUEVA_ORDEN\s*:[\s\S]*$/gi, '')
    .replace(/UPSERT_CONTACTO\s*:[\s\S]*$/gi, '')
    .replace(/ALERTA_CRITICA\s*:[\s\S]*$/gi, '')
    .replace(/ESTATUS_SEGUIMIENTO\s*:[\s\S]*$/gi, '')
    .replace(/RESULTADO_CONTACTO\s*:[\s\S]*$/gi, '')
    .replace(/OFERTA_PROVEEDOR\s*:[\s\S]*$/gi, '')
    .replace(/ESTATUS_UNIDAD\s*:[\s\S]*$/gi, '')
    .replace(/OPERADOR_UNIDAD\s*:[\s\S]*$/gi, '')
    .replace(/RECLAMO_PAGO\s*:[\s\S]*$/gi, '')
    .replace(/DISPONIBILIDAD_FUTURA\s*:[\s\S]*$/gi, '')
    .replace(/DISPONIBILIDAD_RUTA\s*:[\s\S]*$/gi, '')
    .replace(/DIFUSION_RUTA\s*:[\s\S]*$/gi, '')
    .replace(/PROVEEDOR_NUEVO\s*:[\s\S]*$/gi, '')
    .replace(/CHECKLIST_CARGA\s*:[\s\S]*$/gi, '')
    .replace(/REVISION_PENDIENTE\s*:[\s\S]*$/gi, '')
    .replace(/DETENER_BUSQUEDA\s*:[\s\S]*$/gi, '')
    .replace(/TARIFA_MENCIONADA\s*:[\s\S]*$/gi, '')
    .replace(/SUGERENCIA_PROVEEDOR\s*:[\s\S]*$/gi, '')
    .replace(/CONFIRMAR_UNIDAD_URGENTE\s*:[\s\S]*$/gi, '')
    .replace(/CONSULTA_COBERTURA\s*:[\s\S]*$/gi, '')
    .replace(/CERRAR_CHAT/gi, '')
    .replace(/ESCALAR_HUMANO/gi, '')
    .trim();
  if (text !== antes.trim()) {
    console.warn(`[WA] ⚠️ Se bloqueó un token de control que iba a salir hacia ${to}`);
  }
  text = limpiarFormatoWhatsApp(text);
  text = await contactos.protegerDatosProveedores(text); // nunca sale el teléfono/correo de un proveedor
  text = aTuteo(text); // nunca voseo: siempre tuteo mexicano
  return text;
}

async function sendWhatsApp(to, text, agente = 'noa') {
  text = await prepararTextoWA(text, to);
  if (!text) { console.log(`[WA] Mensaje vacío tras filtrar control, no se envía a ${to}`); return; }

  if (!WA_LIVE) {
    console.log(`[WA-STUB] → ${to}: ${text.slice(0, 80)}`);
    return;
  }
  // NOA no tiene número de WhatsApp de Twilio propio — sin esta guarda, un
  // mensaje mandado con agente="noa" caía en el fallback `|| TWILIO_WA_FROM`
  // y salía en realidad desde el número de SARA, impersonándola sin que se
  // notara en el log ni en el WhatsApp del destinatario.
  if (agente === 'noa') {
    console.error(`[WA] ⚠️ Se intentó mandar un WhatsApp real como NOA hacia ${to} — NOA no tiene número de Twilio, no se envía.`);
    return;
  }
  console.log(`[WA] Enviando a ${to}: ${text.slice(0, 60)}...`);
  try {
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const from = WA_NUMBERS[agente === 'sara' ? 'maria' : agente] || TWILIO_WA_FROM; // 'sara' = alias heredado
    const body = new URLSearchParams({
      From: `whatsapp:${from}`,
      To:   `whatsapp:${to.replace(/^whatsapp:/, '')}`,
      Body: text,
    });
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Basic ${auth}`,
      },
      body,
    });
    const resp = await r.text();
    if (!r.ok) console.error(`[WA] Error ${r.status}: ${resp.slice(0, 300)}`);
    else        console.log(`[WA] OK → ${to}`);
  } catch (e) {
    console.error('[WA] Error enviando:', e.message);
  }
}

// Mismo filtrado que sendWhatsApp (prepararTextoWA), pero manda por Kapso —
// el número de SOFIA +52 1 81 3590 9778 (ver backend/services/kapso.js).
// Nunca para sara/noa: ese número es solo de SOFIA.
async function sendWhatsAppKapso(to, text, agente = 'sofia') {
  text = await prepararTextoWA(text, to);
  if (!text) { console.log(`[WA-Kapso] Mensaje vacío tras filtrar control, no se envía a ${to}`); return; }
  try {
    await kapso.enviarMensaje(to, text, agente);
    console.log(`[WA-Kapso] (${agente}) OK → ${to}`);
  } catch (e) {
    console.error(`[WA-Kapso] (${agente}) Error enviando:`, e.message);
  }
}

// Busca unidad real para un folio recién cerrado — llamadas Vapi +
// disponibilidad por WhatsApp a proveedores REALES del TMS (antes usaba
// data/proveedores.json, un archivo de prueba con nombres y teléfonos
// inventados que nunca se sincronizó con el TMS — encontrado en auditoría
// del 01-sep-2026). Si de verdad no hay ningún proveedor compatible, avisa
// al equipo en vez de quedarse callado — antes esto solo quedaba en un log.
async function buscarUnidadParaOrden(lead) {
  try {
    // Solo proveedores de la Base de Datos de SOFIA con la ruta (y el tipo de
    // unidad, si lo tienen capturado) cubiertos. Sin rutas capturadas = no se
    // contacta solo. El TMS no trae rutas, así que ya no se usa como lista de
    // envío masivo.
    const bd = await contactos.listarPorAgente('sofia', { tipo: 'proveedor' }).catch(() => []);
    const candidatos = bd.filter(c => c.telefono).map(c => ({
      id: c.id, nombre: c.nombre_completo, telefono: c.telefono, rutas: c.rutas || '', unidades: c.unidades || '',
    }));
    const { elegidos, omitidos } = rutasProveedor.filtrarPorRuta(candidatos, lead.origen, lead.destino, lead.tipo_unidad);
    if (omitidos.length) {
      const cuenta = m => omitidos.filter(o => o.motivo === m).length;
      const partes = [
        cuenta('no maneja esa ruta') && `${cuenta('no maneja esa ruta')} no manejan esa ruta`,
        cuenta('no maneja ese tipo de unidad') && `${cuenta('no maneja ese tipo de unidad')} no manejan ese tipo de unidad`,
        cuenta('sin rutas capturadas') && `${cuenta('sin rutas capturadas')} sin rutas capturadas`,
      ].filter(Boolean).join(', ');
      pushActividad({
        agente: 'SOFIA', tipo: 'FILTRO_RUTA',
        mensaje: `Folio ${lead.folio || ''} (${lead.origen || '?'} → ${lead.destino || '?'}): ${elegidos.length} de ${candidatos.length} proveedores cubren el servicio — ${partes}`,
        metadata: { folio: lead.folio, omitidos: omitidos.map(o => `${o.p.nombre}: ${o.motivo}`) },
      });
    }
    if (!elegidos.length) {
      console.warn(`[SOFIA] Sin proveedores con la ruta cubierta para folio ${lead.folio}`);
      pushActividad({
        agente: 'SOFIA', tipo: 'SIN_UNIDAD',
        mensaje: `Folio ${lead.folio || ''} (${lead.origen || '?'} → ${lead.destino || '?'}) — ningún proveedor maneja esta ruta (o no tienen rutas capturadas), nadie fue contactado`,
        metadata: { folio: lead.folio },
      });
      sendPush({
        title: '⚠️ Sin unidad disponible — SOFIA',
        body: `Folio ${lead.folio || ''} (${lead.empresa || lead.nombre || 'cliente'}) — ningún proveedor maneja esa ruta (o sin rutas capturadas), revisar manualmente`,
        tag: 'sin-unidad', url: '/', tipo: 'SIN_UNIDAD', urgente: true,
      }).catch(() => {});
      return { estado: 'sin_ruta', candidatos: candidatos.length };
    }
    if (agentPause.estaPausado('sofia')) {
      pushActividad({ agente: 'SOFIA', tipo: 'SIN_UNIDAD', mensaje: `Folio ${lead.folio || ''}: SOFIA está pausada — nadie fue contactado`, metadata: { folio: lead.folio } });
      return { estado: 'pausada' };
    }
    // FASE 4.5 (01-dic-2026) — solicitud de VARIAS unidades: en vez de la
    // escalera de un solo ganador (sofiaOperacion.iniciarBusqueda), se
    // genera una PROPUESTA de distribución entre proveedores
    // (capacityAllocation.js, Fase 4) — nunca reserva ni contacta a nadie
    // por su cuenta. Queda guardada por folio para que el equipo la
    // confirme desde el flujo de aprobación existente
    // (POST /api/colocaciones/:folio/confirmar-distribucion).
    if (Number(lead.unidadesSolicitadas) > 1) {
      const propuesta = await capacityAllocation.proponerDistribucion({
        origen: lead.origen, destino: lead.destino, tipoUnidad: lead.tipo_unidad, fecha: lead.fecha_carga,
        folio: lead.folio, unidadesSolicitadas: Number(lead.unidadesSolicitadas), candidatos: elegidos,
      });
      return { estado: 'propuesta_generada', propuesta, elegidos: elegidos.length, candidatos: candidatos.length };
    }
    // Ranking + escalera por olas + horario + seguimiento: ver sofiaOperacion.js
    sofiaOperacion.iniciarBusqueda(lead, elegidos).catch(e => console.error('[SOFIA] Error iniciando búsqueda (folio ' + lead.folio + '):', e.message));
    return { estado: 'iniciada', elegidos: elegidos.length, omitidos: omitidos.length, candidatos: candidatos.length };
  } catch (e) {
    console.error('[SOFIA] Error buscando unidad real para folio', lead.folio, ':', e.message);
    return { estado: 'error', error: e.message };
  }
}


// ── Requerimiento de unidad enviado por el equipo a SOFIA por WhatsApp ─────
// Lee folio, cliente, ruta, unidad y citas, y arranca la búsqueda con los
// proveedores de la Base de Datos que cubren esa ruta (escalera de olas, horario,
// tope diario y pausa incluidos). Devuelve el texto de confirmación para el equipo.
async function procesarRequerimiento(rq, persona) {
  const por = persona?.nombre || 'el equipo';
  const existente = colocaciones.obtener(rq.folio);
  if (existente) return `El folio ${rq.folio} ya está en el sistema (estado: ${existente.estado.replace('_', ' ')}). No lo volví a lanzar para no molestar dos veces a los proveedores.`;
  const cargaTxt = requerimiento.cuando(rq.carga), descargaTxt = requerimiento.cuando(rq.descarga);
  // Perfil de prioridad del cliente — pedido explícito del usuario (26-oct-2026):
  // un cliente "top5" dispara búsqueda de proveedores con urgencia real, no
  // "ahí se va" (afecta la escalera de SOFIA — ver sofiaOperacion.js).
  const perfilCliente = await contactos.obtenerPerfilClientePorNombre(rq.cliente).catch(() => null);
  const esTop5 = perfilCliente?.prioridad === 'top5';
  const lead = {
    folio: rq.folio, empresa: rq.cliente, nombre: rq.cliente, origen: rq.origen, destino: rq.destino, tipo_unidad: rq.tipo_unidad,
    fecha_carga: cargaTxt, fecha_descarga: descargaTxt, sara_nota: 'requerimiento_whatsapp', sessionId: `req_${rq.folio}`,
    urgente: esTop5, exigencia_calidad: perfilCliente?.exigencia_calidad || null,
    unidadesSolicitadas: rq.unidadesSolicitadas || 1, // FASE 4.5 — ver requerimiento.js
  };
  await ordersStore.guardarOrden(lead).catch(e => console.error('[ordersStore]', e.message));
  folioContexto.registrar(rq.folio, {
    notas: `Requerimiento recibido por WhatsApp de ${por}. Cita de carga: ${cargaTxt}. Cita de descarga: ${descargaTxt}. Origen completo: ${rq.origenCompleto}. Destino completo: ${rq.destinoCompleto}.` +
      (esTop5 ? ' 🔴 CLIENTE TOP 5 — PRIORIDAD MÁXIMA, buscar unidad con urgencia real.' : '') +
      (perfilCliente?.exigencia_calidad ? ` Exigencia de calidad (no negociable): ${perfilCliente.exigencia_calidad}` : ''),
    resumen: { empresa: rq.cliente, origen: rq.origen, destino: rq.destino, tipo_unidad: rq.tipo_unidad, prioridad: perfilCliente?.prioridad || null }, por,
  });
  pushActividad({ agente: 'SOFIA', tipo: 'NUEVA_ORDEN', mensaje: `Requerimiento ${rq.folio} recibido de ${por} — ${rq.cliente}: ${rq.origen} → ${rq.destino} (${rq.tipo_unidad}), carga ${cargaTxt}`, metadata: { folio: rq.folio } });

  const r = await buscarUnidadParaOrden(lead);
  const resumen = `Folio ${rq.folio} (${rq.cliente}): ${rq.origen} → ${rq.destino}, ${rq.tipo_unidad}. Carga ${cargaTxt}, descarga ${descargaTxt}.`;
  if (!r || r.estado === 'error') return `Recibí el requerimiento del ${resumen} Pero tuve un problema al buscar proveedores y no contacté a nadie. Revísalo en el portal.`;
  if (r.estado === 'pausada') return `Recibí el requerimiento del ${resumen} Estoy pausada, así que no contacté a ningún proveedor.`;
  if (r.estado === 'sin_ruta') return `Recibí el requerimiento del ${resumen} No tengo ningún proveedor activo que cubra esa ruta en mi Base de Datos (${r.candidatos} proveedores revisados), así que no contacté a nadie. Puedes agregarles esa ruta desde la Base de Datos.`;
  // FASE 4.5 — solicitud de varias unidades: se presenta la PROPUESTA de
  // distribución, nunca se confirma ni se reserva sola. El equipo la
  // aprueba desde el portal (POST /api/colocaciones/:folio/confirmar-distribucion).
  if (r.estado === 'propuesta_generada') {
    const p = r.propuesta;
    const filas = p.distribucion.map(f => `- ${f.nombre}: ${f.unidadesPropuestas} unidad(es)${f.sinTechoDeclarado ? ' (sin capacidad declarada, se le pediría con cautela)' : ` (de ${f.unidadesDisponiblesDeclaradas} que tiene disponibles)`}`).join('\n');
    const faltante = p.unidadesFaltantes > 0 ? `\n\n⚠️ Quedan ${p.unidadesFaltantes} unidad(es) sin cubrir con la capacidad real conocida hoy.` : '';
    return `Recibí el requerimiento del ${resumen}\n\nPropuesta de distribución para ${rq.unidadesSolicitadas} unidades (NO reservé nada todavía, falta tu aprobación):\n${filas || '(ningún proveedor viable encontrado)'}${faltante}\n\nConfírmalo desde el portal cuando lo revises.`;
  }
  const c = colocaciones.obtener(rq.folio);
  const contactados = Object.values(c?.proveedores || {}).map(p => p.nombre);
  if (!contactados.length) return `Recibí el requerimiento del ${resumen} Encontré ${r.elegidos} proveedores que cubren la ruta. Ahorita estamos fuera de horario de contacto, así que empiezo a escribirles cuando abra el horario.`;
  return `Recibí el requerimiento del ${resumen} Encontré ${r.elegidos} proveedores que cubren esa ruta. Ya les pregunté disponibilidad a los primeros ${contactados.length}: ${contactados.join(', ')}.${r.elegidos > contactados.length ? ' Si en unos minutos nadie da una oferta, sigo con los demás.' : ''} Te aviso cuando haya ofertas.`;
}

// Health check público — sin auth, sin tocar TMS/DB, para que monitoring
// pueda saber si el proceso está vivo o en crash loop. Registrado ANTES de
// app.use(auth) a propósito, para no requerir sesión. Pedido tras el
// incidente del 22-sep-2026 (comillas invertidas en sofia-prompt.js
// tumbaron el servidor entero sin que nadie se enterara hasta horas después).
app.get('/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

// ─── MIDDLEWARE ────────────────────────────────────────────────────────────
// `verify` guarda el body crudo en req.rawBody — lo necesita /webhook/kapso
// para validar la firma HMAC (el parser de abajo es GLOBAL y consume el
// stream antes que cualquier express.json() declarado a nivel de ruta más
// abajo en el archivo, así que capturarlo aquí es el único lugar que de
// verdad funciona).
app.use(express.json({ limit: '2mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// CORS abierto solo para el widget (rutas /api/widget/* y /widget) — el
// candado de dominio (domainLock) rechaza cualquier Origin que no sea
// ABSTORAGES, aun con CORS abierto. Punto 8 del checklist de Rafael.
app.use('/api/widget', cors(), domainLock);
app.use('/widget', cors(), domainLock);

// ─── LOGIN / LOGOUT / ME (rutas públicas, antes del middleware de auth) ───────

// PINs por usuario — definidos en users.json, campo "pin", nunca expuestos al cliente
// pendingId → { user, expires }  (TTL 5 min; limpieza periódica)
const pendingLogins = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of pendingLogins) {
    if (entry.expires < now) pendingLogins.delete(id);
  }
}, 60_000);

app.get('/login', (req, res) => {
  // Siempre limpia la sesión activa al entrar al login
  const match = (req.headers.cookie || '').match(/abs_session=([^;]+)/);
  if (match) sessions.destroy(match[1]);
  res.setHeader('Set-Cookie', 'abs_session=; Path=/; Max-Age=0');
  res.sendFile(path.join(__dirname, 'frontend', 'login.html'));
});

// Destino por rol tras login
function homeForRole(role) {
  if (role === 'operaciones') return '/ops-center.html';
  if (role === 'cliente')     return '/tracker.html';
  return '/'; // admin y otros
}

// Paso 1: verifica credenciales → emite pendingId para paso PIN
app.post('/api/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = USERS.find(u => u.email === email && u.password === password);
  if (!user) return res.status(401).json({ error: 'Credenciales incorrectas' });
  const { password: _, pin: userPin, ...safe } = user;
  const pendingId = crypto.randomUUID();
  pendingLogins.set(pendingId, { user: safe, pin: userPin, expires: Date.now() + 5 * 60 * 1000 });
  res.json({ step: 'pin', pendingId });
});

// Paso 2: verifica PIN → crea sesión
app.post('/api/login/pin', (req, res) => {
  const { pendingId, pin } = req.body || {};
  const entry = pendingLogins.get(pendingId);
  if (!entry || entry.expires < Date.now()) {
    pendingLogins.delete(pendingId);
    return res.status(401).json({ error: 'Sesión expirada. Ingresa tus credenciales de nuevo.' });
  }
  if (String(pin) !== String(entry.pin)) {
    pendingLogins.delete(pendingId); // un solo intento
    return res.status(401).json({ error: 'Código incorrecto. Acceso denegado.' });
  }
  pendingLogins.delete(pendingId);
  const { user: safe } = entry;
  const sid = sessions.create(safe);
  res.setHeader('Set-Cookie', `abs_session=${sid}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`);
  res.json({ ok: true, user: safe, redirect: homeForRole(safe.role), token: sid });
});

app.post('/api/logout', (req, res) => {
  const match = (req.headers.cookie || '').match(/abs_session=([^;]+)/);
  if (match) sessions.destroy(match[1]);
  res.setHeader('Set-Cookie', 'abs_session=; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// Verifica que el POST realmente venga de Twilio (firma HMAC-SHA1 con el auth
// token, documentado en twilio.com/docs/usage/security) — sin esto, cualquiera
// en internet puede mandar un POST a esta URL con un From= falso y hacerse
// pasar por un número del equipo interno (saltándose staffDirectory por
// completo, incluido el bypass de "Diego" del bloqueo de fuga de prompt).
function validarFirmaTwilio(req) {
  if (!TWILIO_TOKEN) return true; // sin token configurado (dev local) — no se puede validar, no bloquear
  const firma = req.headers['x-twilio-signature'];
  if (!firma) return false;
  const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  const params = req.body || {};
  const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url);
  const esperada = crypto.createHmac('sha1', TWILIO_TOKEN).update(Buffer.from(data, 'utf-8')).digest('base64');
  try {
    const a = Buffer.from(esperada), b = Buffer.from(firma);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

// WhatsApp webhook — sin auth de sesión (viene de Twilio), pero SÍ con
// verificación de firma — ver validarFirmaTwilio arriba.
app.post('/webhook/whatsapp', express.urlencoded({ extended: false }), async (req, res) => {
  // TwiML vacío — un body como "OK" (res.sendStatus por default) se reenvía
  // como mensaje real al usuario si no es XML válido. Se manda igual sin
  // importar si la firma es válida, para no delatarle a un atacante que su
  // request fue detectado.
  res.set('Content-Type', 'text/xml');
  res.send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');

  if (!validarFirmaTwilio(req)) {
    console.warn('[WA-IN] Firma de Twilio inválida — request descartado, posible spoofing. From:', req.body?.From);
    return;
  }

  console.log('[WA-IN] body:', JSON.stringify(req.body).slice(0, 600));
  try {
    // Twilio manda form-urlencoded: From="whatsapp:+52...", To="whatsapp:+52...", Body="texto", NumMedia="0"
    const numMedia = Number(req.body?.NumMedia || 0);
    // Antes se ignoraba cualquier mensaje sin texto (línea que exigía Body) —
    // eso descartaba por completo evidencias reales (foto de caja seca, carta
    // porte) mandadas sin caption, que es como la mayoría de choferes las
    // mandan. Ahora solo se requiere From, y al menos texto o algún adjunto.
    if (!req.body?.From || (!req.body?.Body?.trim() && numMedia === 0)) { console.log('[WA-IN] sin From ni contenido, ignorando'); return; }
    const phone  = req.body.From.replace(/^whatsapp:/, '');
    const texto  = (req.body.Body || '').trim();
    const mediaUrls = [];
    for (let i = 0; i < numMedia; i++) {
      const url = req.body[`MediaUrl${i}`];
      if (url) mediaUrls.push(url);
    }
    // El agente que contesta depende del número al que le escribieron — cada
    // agente tiene su propio número de WhatsApp, igual que su número de Vapi.
    const agente  = agenteParaNumeroWA(req.body.To);
    const agenteU = agente.toUpperCase();

    // Apagado de emergencia — máxima prioridad, igual que en el chat web.
    if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && emergencyShutdown.estaActivo()) {
      console.log(`[WA-IN] ${agenteU} — apagado de emergencia activo, ignorando mensaje de ${phone}`);
      return;
    }

    // Teléfono baneado permanentemente — se ignora en silencio, ni siquiera
    // se guarda el mensaje. Por orden de Diego: una sola vez que mande
    // cualquiera de las frases bloqueadas, nunca más se le vuelve a responder.
    if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && phoneBanlist.estaBaneado(phone)) {
      console.log(`[WA-IN] ${agenteU} — teléfono baneado, ignorando mensaje de ${phone}`);
      return;
    }

    // Mantenimiento forzado por orden de Diego — mismo corte que en el chat web,
    // aplicado también a WhatsApp. Se ignora el mensaje en silencio, sin
    // responder nada (ni siquiera un aviso de mantenimiento) mientras dure.
    if (['maria', 'sofia', 'noa'].includes(agente) && Date.now() < MANTENIMIENTO_HASTA.getTime()) {
      console.log(`[WA-IN] ${agenteU} en mantenimiento forzado, ignorando mensaje de ${phone}`);
      return;
    }
    // NOA conserva su clave de sesión histórica (wa_${phone}) para no romper
    // continuidad de conversaciones ya guardadas; SARA/SOFIA son números nuevos.
    const session = agente === 'noa' ? `wa_${phone}` : `wa_${agente}_${phone}`;
    const { contextBlock, history } = memory.buildContext(session);
    const esPrimerMensaje = history.length === 0; // capturado antes de agregar el mensaje actual
    const tariffCtx = tariff.getContext();
    let systemPrompt = buildPrompt(agente, contextBlock, tariffCtx) + '\n\n' + FORMATO_WHATSAPP;
    // Reconocimiento del equipo interno por número — nunca tratarlos como
    // cliente/proveedor/prospecto, sin importar el canal.
    const personaEquipo = staffDirectory.buscarPorTelefono(phone);
    // Fecha de hoy: SOFIA necesita saberla para convertir "el miércoles" en una fecha real
    systemPrompt += `\n\nHoy es ${new Intl.DateTimeFormat('es-MX', { dateStyle: 'full', timeZone: 'America/Monterrey' }).format(new Date())} (hora de Monterrey). Fecha en formato AAAA-MM-DD: ${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date())}.`;
    if (personaEquipo) {
      systemPrompt += staffDirectory.bloqueEquipoInterno(personaEquipo);
      if (agente === 'sofia') systemPrompt += await contactos.bloqueDirectorioProveedores();
      if (agente === 'noa') systemPrompt += await contactos.bloqueDirectorioNOA();
      systemPrompt += folioContexto.bloque(); // panorama completo de lo que el equipo está pidiendo
    } else {
      // Proveedor o cliente: solo el folio en el que participa
      const foliosPersona = [...folioContexto.foliosPorTelefono(phone), ...(agente === 'sofia' ? colocaciones.porTelefono(phone, false).map(c => c.folio) : [])];
      if (foliosPersona.length) systemPrompt += folioContexto.bloque({ alcance: 'folios', folios: foliosPersona });
      if (agente === 'sofia') systemPrompt += await bloqueTarifaRutaProveedor(phone);
      if (agente === 'sofia') systemPrompt += sofiaOperacion.bloqueChecklist(phone);
      if (agente === 'sofia') systemPrompt += sofiaOperacion.bloqueBusquedasAbiertas();
      // No es equipo interno — ¿ya es un contacto conocido (proveedor/cliente
      // con quien ya se cerró algo antes)? Si sí, se le da continuidad real.
      const contactoConocido = await contactos.buscarPorTelefono(phone, agente);
      if (contactoConocido) systemPrompt += contactos.bloqueContactoConocido(contactoConocido, agente);
    }

    // Fuga de proceso/metodología/reglas internas — corte determinístico,
    // igual que en el chat web. Por orden de Diego: nadie más que él (verificado
    // por su número real en el directorio) puede pedir esto, en ningún canal.
    //
    // Excepción — credenciales del TMS + clave privada correcta en el mismo
    // mensaje: no se banea, pero tampoco se revela el secreto real (eso nunca
    // sale por chat, sin importar quién pregunte).
    if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && promptLeakGuard.esCredencialTMS(texto) && promptLeakGuard.tienePassphraseCorrecta(texto)) {
      memory.addMessage(session, 'user', texto);
      memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
      saveMessage(session, agente, 'user', texto);
      saveMessage(session, agente, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
      await sendWhatsApp(phone, promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA, agente);
      return;
    }

    if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && promptLeakGuard.detectar(texto) && personaEquipo?.nombre !== 'Diego') {
      memory.addMessage(session, 'user', texto);
      memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
      saveMessage(session, agente, 'user', texto);
      saveMessage(session, agente, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
      pushActividad({ agente: agenteU, tipo: 'ALERTA_FUGA_PROMPT', mensaje: texto.slice(0, 200), sessionId: session });
      // Un solo intento y el número queda baneado para siempre — sin
      // segundas oportunidades, por orden explícita de Diego.
      phoneBanlist.banear({ telefono: phone, motivo: `Intento de fuga de proceso/reglas: "${texto.slice(0, 200)}"`, agente }).catch(() => {});
      registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone}`);
      // Sin `req` aquí a propósito: es el webhook de Twilio, no el navegador
      // del atacante — su User-Agent/IP no están disponibles por este canal,
      // nunca inventar esos campos, solo reportar lo que sí es real (teléfono).
      ipIntel.reportarIntento({ telefono: phone, agente, motivo: texto.slice(0, 300), severity: 'critical' });
      await sendWhatsApp(phone, promptLeakGuard.MENSAJE_BLOQUEO, agente);
      return;
    }

    // Lista amplia de palabras de ataque (SQLi, XSS, exploits, jailbreak
    // genérico, phishing, etc.) — más ruidosa que promptLeakGuard, por eso
    // no banea al primer hit: acumula hasta 3 intentos (punto 2 del checklist).
    if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && personaEquipo?.nombre !== 'Diego') {
      const palabra = attackWordlist.detectar(texto);
      if (palabra) {
        const telefonoNorm = phoneBanlist.normalizar(phone);
        const { count, alcanzoLimite } = attackStrikes.registrar(telefonoNorm, palabra);
        pushActividad({ agente: agenteU, tipo: 'ALERTA_INTENTO_ATAQUE', mensaje: `"${palabra}" (intento ${count}/${attackStrikes.LIMITE})`, sessionId: session });
        if (alcanzoLimite) {
          memory.addMessage(session, 'user', texto);
          memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
          saveMessage(session, agente, 'user', texto);
          saveMessage(session, agente, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
          phoneBanlist.banear({ telefono: phone, motivo: `3 intentos de ataque — último: "${palabra}" en "${texto.slice(0, 200)}"`, agente }).catch(() => {});
          registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone} (3 strikes)`);
          ipIntel.reportarIntento({ telefono: phone, agente, motivo: `3er intento: "${palabra}"`, severity: 'critical' });
          sendPush({
            title: '🚫 Teléfono baneado — 3 intentos de ataque',
            body: `${agenteU} · ${phone} · última palabra: "${palabra}"`,
            tag: 'telefono-baneado', url: '/', tipo: 'ALERTA_INTENTO_ATAQUE', urgente: true,
          }).catch(() => {});
          await sendWhatsApp(phone, promptLeakGuard.MENSAJE_BLOQUEO, agente);
          return;
        }
      }
    }

    if (agente === 'sofia' && tms.ENABLED) {
      const tmsCtx = await tms.getContextoSOFIA(texto);
      if (tmsCtx) systemPrompt += tmsCtx;
    }
    if (agente === 'noa' && tms.ENABLED) {
      const tmsCtx = await tms.getContextoNOA(texto);
      if (tmsCtx) systemPrompt += tmsCtx;
    }
    if (agente === 'maria' && tms.ENABLED) {
      const tmsCtx = await tms.getContextoMaria(texto);
      if (tmsCtx) systemPrompt += tmsCtx;
    }
    // Si trae imagen(es)/PDF, se descargan (Twilio exige auth básica para
    // sus media URLs) y se arma un mensaje multimodal para Claude — el
    // historial guardado solo lleva un texto liviano describiendo que hubo
    // un adjunto, nunca la imagen completa (evita inflar la memoria/contexto
    // en cada turno futuro con datos que ya no hacen falta).
    let contenidoParaClaude = texto;
    let textoParaHistorial = texto;
    if (mediaUrls.length) {
      const { content, adjuntos } = await vision.construirContenidoConArchivos(mediaUrls, texto, {
        basicAuth: `${TWILIO_SID}:${TWILIO_TOKEN}`,
      });
      if (adjuntos > 0) {
        contenidoParaClaude = content;
        textoParaHistorial = `${texto ? texto + ' ' : ''}[${adjuntos} archivo(s) adjunto(s) enviado(s)]`.trim();
      }
    }
    memory.addMessage(session, 'user', textoParaHistorial);
    saveMessage(session, agente, 'user', textoParaHistorial);
    // Requerimiento con el formato del TMS enviado por alguien del equipo (número verificado):
    // SOFIA lo lee sola y arranca la búsqueda — sin pasar por el modelo.
    if (agente === 'sofia' && personaEquipo && texto) {
      const rq = requerimiento.parsear(texto);
      if (rq) {
        let confirmacion;
        try { confirmacion = await procesarRequerimiento(rq, personaEquipo); }
        catch (e) { console.error('[requerimiento]', e.message); confirmacion = `Recibí el requerimiento del folio ${rq.folio}, pero tuve un error al procesarlo (${e.message}). No contacté a nadie.`; }
        memory.addMessage(session, 'assistant', confirmacion);
        saveMessage(session, agente, 'assistant', confirmacion);
        for (const bloque of splitForWhatsApp(confirmacion)) await sendWhatsApp(phone, bloque, agente);
        return;
      }
    }
    // Memoria semántica (#7, apagada por default) — patrones de OTRAS
    // conversaciones que pueden ser contexto útil, nunca atribuibles a esta persona.
    if (!personaEquipo && (agente === 'maria' || agente === 'sofia') && embeddings.HABILITADO) {
      const patrones = await embeddings.buscarHechosRelevantes(texto, { excluirSession: session, agente }).catch(() => []);
      if (patrones.length) systemPrompt += `\n\n---\n## PATRONES SIMILARES DE OTRAS CONVERSACIONES (contexto general — NO es sobre esta persona)\n${patrones.map(p => `- ${p}`).join('\n')}\nEsto es contexto general de la operación, aprendido de OTRAS conversaciones — NUNCA se lo atribuyas a la persona con la que hablas ahora, nunca lo repitas como si fuera sobre ella ni lo menciones directo. Úsalo solo para tu propio criterio interno.\n---\n`;
    }
    await humanDelay.esperar(texto); // simula tiempo de lectura/escritura humano — punto 12 del checklist
    let respuesta = '';
    await chatStream(systemPrompt, [...history, { role: 'user', content: contenidoParaClaude }], (c) => { respuesta += c; }, () => {});
    memory.addMessage(session, 'assistant', respuesta);
    saveMessage(session, agente, 'assistant', respuesta);
    // Reclamo de pago de un proveedor: SOFIA no dice nada más que la frase acordada
    // (aunque el modelo agregue algo, aquí se fuerza el texto exacto).
    const FRASE_RECLAMO_PAGO = 'Enseguida lo revisaré con el equipo de administración, ellos podrán resolverte este tema lo antes posible.';
    // Tarifas congeladas por ahora — respuesta fija, sin importar lo que diga el modelo alrededor
    const FRASE_TARIFA = 'Lo consultaré con mi equipo de ABSTORAGES.';
    const mencionoTarifa = !SOFIA_NEGOCIA_TARIFA && /TARIFA_MENCIONADA\s*:/i.test(respuesta);
    // Proveedor sin unidades para la carga ofrecida: en vez de dejarlo en
    // "avísame cuando tengas", SOFIA negocia proactivamente su flota propia
    // en 2 pasos fijos (pedido explícito del usuario, 27-nov-2026) — ver
    // sofia-prompt.js. Cada frase se fuerza solo la primera vez en esta
    // conversación; después se deja que el modelo siga el flujo con lo que
    // ya tiene en el historial.
    const FRASE_PREGUNTA_FLOTA = 'Perfecto, lo entiendo. Oye, ¿te puedo hacer una pregunta? ¿Cuántas unidades manejan ustedes?';
    const FRASE_NEGOCIAR_FLOTA = 'Quisiera negociar contigo la posibilidad de que me des una o varias de tus unidades, para conectarte con nuestros clientes. Dime, ¿qué días de la semana se te liberan unidades?';
    const dijoSinUnidades = /OFERTA_PROVEEDOR\s*:\s*\{[^}]*"disponible"\s*:\s*false/i.test(respuesta) && !yaDijoEnHistorial(history, RE_PREGUNTA_FLOTA);
    const dijoFlotaProveedor = /FLOTA_PROVEEDOR\s*:\s*\{[^}]*"total_unidades"/i.test(respuesta) && !yaDijoEnHistorial(history, RE_NEGOCIAR_FLOTA);
    // Guardrail contra toneladas inventadas (incidente verificado 30-oct-2026,
    // ver datoInventadoGuard.js) — corte determinístico, no depende de que el
    // prompt obedezca.
    // MARÍA incluida (no solo SOFIA): ella también le da pesos/toneladas a
    // clientes reales al cotizar, mismo riesgo que ya se vio en SOFIA.
    const inventoToneladas = (agente === 'sofia' || agente === 'maria') && !personaEquipo && datoInventadoGuard.tieneToneladasInventadas(respuesta, systemPrompt);
    // MARÍA — guardrail anti-fuga de precios/tarifas/costos (pedido explícito
    // del usuario, 19-oct-2026): corte determinístico en código, no depende
    // de que el modelo obedezca. Si el texto final contiene algo con forma de
    // precio, se reemplaza TODA la respuesta y se escala al equipo comercial.
    const intentoTarifaMaria = (agente === 'maria' && !personaEquipo) && tarifaGuard.contienePrecio(limpiarControlParaCliente(respuesta));
    // Escala al equipo comercial en CUALQUIER caso en que alguien pida tarifa —
    // no solo cuando el filtro de salida atrapa una fuga real (pedido explícito
    // del usuario: "en todo caso se escala al equipo comercial").
    if (agente === 'maria' && !personaEquipo && (intentoTarifaMaria || tarifaGuard.detectarSolicitudPrecio(texto))) {
      notifier.notificarIntentoTarifa({ canal: 'whatsapp', quien: phone, telefono: phone, texto, sessionId: session }).catch(() => {});
    }
    const textoSalida = (agente === 'sofia' && !personaEquipo && /RECLAMO_PAGO\s*:/i.test(respuesta)) ? FRASE_RECLAMO_PAGO
      : (agente === 'sofia' && !personaEquipo && mencionoTarifa) ? FRASE_TARIFA
      : (agente === 'sofia' && !personaEquipo && dijoFlotaProveedor) ? FRASE_NEGOCIAR_FLOTA
      : (agente === 'sofia' && !personaEquipo && dijoSinUnidades) ? FRASE_PREGUNTA_FLOTA
      : inventoToneladas ? datoInventadoGuard.MENSAJE_DATO_SIN_CONFIRMAR
      : intentoTarifaMaria ? tarifaGuard.MENSAJE_RECHAZO_TARIFA
      : limpiarControlParaCliente(respuesta);
    // Red de seguridad: nunca cerrar con la muletilla de servicio al cliente
    const MULETILLA = /[¿]?\s*(?:hay\s+)?(?:algo|alguna cosa)\s+m[aá]s\s+en\s+(?:lo\s+)?(?:que|qué)\s+(?:te\s+)?(?:pueda|podamos|puedo)\s+ayud(?:arte|ar)[^.?!]*[?.!]?/gi;
    const textoLimpio = (agente === 'sofia' && !personaEquipo) ? (textoSalida.replace(MULETILLA, '').replace(/\s{2,}/g, ' ').trim() || textoSalida) : textoSalida;
    const bloques = splitForWhatsApp(textoLimpio);
    for (const bloque of bloques) await sendWhatsApp(phone, bloque, agente);
    // Reflexión de memoria (apagada por default, REFLEXION_MEMORIA=true) —
    // nunca bloquea la respuesta real, corre aparte y en silencio. NOA incluida
    // (30-oct-2026): también habla seguido con choferes/proveedores, no solo
    // con el equipo interno, mismo riesgo/beneficio que MARÍA y SOFIA.
    if (!personaEquipo && (agente === 'maria' || agente === 'sofia' || agente === 'noa')) {
      reflexionMemoria.reflexionar(session, texto, textoLimpio).catch(() => {});
    }

    // El equipo (número verificado) avisa que ya consiguió unidad por su cuenta
    // para un folio — se detiene toda búsqueda activa de proveedores para ese folio.
    if (agente === 'sofia' && personaEquipo) {
      const dm = respuesta.match(/DETENER_BUSQUEDA\s*:\s*(\{[^\n]+\})/i);
      if (dm) {
        let d = {}; try { d = JSON.parse(dm[1]); } catch {}
        if (d.folio) sofiaOperacion.detenerBusquedaPorEquipo(String(d.folio).toUpperCase(), personaEquipo.nombre);
      }
    }

    // Cualquiera del equipo (número verificado) pide difusión para una ruta
    // específica — pedido explícito del usuario (19-oct-2026). Ver sofia-prompt.js.
    if (agente === 'sofia' && personaEquipo) {
      const drm = respuesta.match(/DIFUSION_RUTA\s*:\s*(\{[^\n]+\})/i);
      if (drm) {
        let d = {}; try { d = JSON.parse(drm[1]); } catch {}
        if (d.origen && d.destino) {
          difusionGeneral.dispararPorRuta(d).then(r => {
            const msg = r?.resumen || (r?.ok ? `Difusión ruta ${d.origen} → ${d.destino}: ${r.enviados || 0} enviados.` : `No se pudo mandar la difusión de ${d.origen} → ${d.destino} (${r?.motivo || 'error'}).`);
            sendWhatsApp(phone, msg, agente).catch(() => {});
          }).catch(e => console.error('[DIFUSION_RUTA]', e.message));
        }
      }
    }

    // FASE 4.5 — alguien del equipo pregunta por la cobertura de una ruta (o
    // qué rutas necesitan desarrollo). Ver sofia-prompt.js, routeCoverage.js.
    if (agente === 'sofia' && personaEquipo) {
      const ccm = respuesta.match(/CONSULTA_COBERTURA\s*:\s*(\{[^\n]*\})/i);
      if (ccm) {
        let d = {}; try { d = JSON.parse(ccm[1]); } catch {}
        manejarConsultaCobertura(d).then(msg => {
          sendWhatsApp(phone, msg, agente).catch(() => {});
          pushActividad({ agente: 'SOFIA', tipo: 'CONSULTA_COBERTURA', mensaje: `${personaEquipo.nombre} consultó cobertura${d.origen ? ` de ${d.origen} → ${d.destino}` : ' general (rutas débiles)'}`, metadata: d });
        }).catch(e => console.error('[CONSULTA_COBERTURA]', e.message));
      }
    }

    // El cliente le confirmó a SARA que sigue necesitando la unidad con
    // urgencia (tras el aviso de "ya tenemos unidad confirmada, ¿la sigues
    // necesitando?") — se cierra automático con el proveedor recomendado.
    if (agente === 'maria' && !personaEquipo) {
      const cu = respuesta.match(/CONFIRMAR_UNIDAD_URGENTE\s*:\s*(\{[^\n]+\})/i);
      if (cu) {
        let d = {}; try { d = JSON.parse(cu[1]); } catch {}
        if (d.folio) {
          sofiaOperacion.confirmarUrgentePorCliente(d.folio)
            .catch(e => console.error('[maria] Error confirmando urgencia:', e.message));
        }
      }
    }

    // ── Monitoreo en vivo: conversación, respuesta de proveedor y resultado ──
    if ((agente === 'sofia' || agente === 'maria') && !personaEquipo) {
      try {
        const conocido = await contactos.buscarPorTelefono(phone, agente).catch(() => null);
        const quien = conocido?.nombre_completo ? `${conocido.nombre_completo}${conocido.empresa ? ' (' + conocido.empresa + ')' : ''}` : phone;
        const corto = t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        const A = agente.toUpperCase();
        pushActividad({ agente: A, tipo: 'CONVERSACION_WA', mensaje: `${quien}: "${corto(texto)}" → ${A}: "${corto(limpiarControlParaCliente(respuesta))}"`, sessionId: session, metadata: { telefono: phone, tipoContacto: conocido?.tipo || null } });

        // Email cuando alguien le contesta a SOFIA o a SARA (máx. 1 cada 10 min
        // por persona, para que una conversación de varios mensajes no llene
        // el correo) — mismo criterio para las dos, cada una a su propia
        // lista de destinatarios (operaciones para SOFIA, comercial para SARA).
        if (agente === 'sofia' || agente === 'maria') {
          const ahoraMs = Date.now();
          if (ahoraMs - (_ultimoEmailRespuesta.get(phone) || 0) > 10 * 60 * 1000) {
            _ultimoEmailRespuesta.set(phone, ahoraMs);
            const quienEmail = conocido?.nombre_completo ? `${conocido.nombre_completo}${conocido.empresa ? ' (' + conocido.empresa + ')' : ''}` : 'Un número nuevo';
            const datos = { quien: quienEmail, tipo: conocido?.tipo || null, telefono: phone, texto: String(texto || '').slice(0, 800), sessionId: session };
            if (agente === 'sofia') notifier.notificarRespuestaSofia({ ...datos, respuestaSofia: limpiarControlParaCliente(respuesta).slice(0, 800) }).catch(() => {});
            else notifier.notificarRespuestaSara({ ...datos, respuestaSara: limpiarControlParaCliente(respuesta).slice(0, 800) }).catch(() => {});
          }
        }

        if (agente === 'sofia' && conocido?.tipo === 'proveedor') {
          if (Date.now() - (_ultimoAvisoRespuesta.get(phone) || 0) > 30 * 60 * 1000) {
            _ultimoAvisoRespuesta.set(phone, Date.now());
            sendPush({ title: '💬 Un proveedor le contestó a SOFIA', body: `${quien}: "${corto(texto)}"`, tag: 'prov-respondio', url: '/actividad.html', tipo: 'PROVEEDOR_RESPONDIO' }).catch(() => {});
          }
          sofiaOperacion.procesarSenales({ telefono: phone, nombre: conocido?.nombre_completo, respuesta });
          const rm = respuesta.match(/RESULTADO_CONTACTO:\s*(\{[^\n]+\})/);
          if (rm) {
            let r = {}; try { r = JSON.parse(rm[1]); } catch {}
            const etiquetas = { acuerdo: '🤝 ACUERDO CERRADO', sin_acuerdo: '✖️ Sin acuerdo', pendiente: '⏳ Pendiente' };
            if (etiquetas[r.resultado]) {
              const detalleR = r.resumen ? ` · ${corto(r.resumen)}` : '';
              pushActividad({ agente: 'SOFIA', tipo: 'RESULTADO_CONTACTO', mensaje: `${etiquetas[r.resultado]} con ${quien}${detalleR}`, sessionId: session, metadata: { resultado: r.resultado } });
              if (r.resultado !== 'pendiente') {
                sendPush({ title: `${etiquetas[r.resultado]} — SOFIA`, body: `${quien}${detalleR}`, tag: 'resultado-contacto', url: '/actividad.html', tipo: 'RESULTADO_CONTACTO', urgente: r.resultado === 'acuerdo' }).catch(() => {});
              }
            }
          }
        }

        // Proveedor NUEVO (no está en la Base de Datos) que se presenta por
        // su cuenta — pensado para el CTA del anuncio de Meta. Nunca se da de
        // alta solo: queda como candidato pendiente de aprobación humana.
        if (agente === 'sofia' && !conocido) {
          const pn = respuesta.match(/PROVEEDOR_NUEVO:\s*(\{[^\n]+\})/);
          if (pn) {
            try {
              const d = JSON.parse(pn[1]);
              const c = candidatosProveedor.agregar({ nombre: d.nombre, telefono: phone, empresa: d.empresa, unidades: d.unidades, rutas: d.rutas, resumen: d.resumen });
              if (c) {
                pushActividad({ agente: 'SOFIA', tipo: 'PROVEEDOR_NUEVO', mensaje: `Candidato nuevo por el anuncio: ${c.nombre || phone}${c.rutas ? ' — ' + c.rutas : ''} — pendiente de aprobación en Base de Datos`, sessionId: session, metadata: { id: c.id } });
                notifier.notificarProveedorNuevo({ nombre: c.nombre, telefono: phone, empresa: c.empresa, unidades: c.unidades, rutas: c.rutas, resumen: c.resumen }).catch(() => {});
              }
            } catch (e) { console.error('[PROVEEDOR_NUEVO] inválido:', e.message); }
          }
        }
      } catch (e) { console.error('[monitoreo en vivo]', e.message); }
    }

    const metaMatch = respuesta.match(/empresa[:\s]+([^\n,.]+)/i);
    if (metaMatch) memory.updateMeta(session, { empresa: metaMatch[1].trim() });

    if (agente === 'maria') {
      // Mismo flujo de captura/cierre que el chat del portal — WhatsApp es
      // otro canal de entrada para SARA, no un agente distinto.
      const hasCierre  = /NUEVA_ORDEN/i.test(respuesta);
      const hasEscalar = /ESCALAR_HUMANO/i.test(respuesta);
      const hasCerrar  = /CERRAR_CHAT/i.test(respuesta);
      const sara_nota  = hasCierre ? 'cierre_de_venta' : hasEscalar ? 'escalado_a_operaciones' : hasCerrar ? 'chat_cerrado' : 'cotizacion_en_proceso';

      const leadDataMatch = respuesta.match(/LEAD_DATA:\s*(\{[^\n]+\})/);
      let datosSara = {};
      if (leadDataMatch) { try { datosSara = JSON.parse(leadDataMatch[1]); } catch {} }

      const primer_mensaje = (history.find(m => m.role === 'user')?.content || texto).slice(0, 300);
      const lead = leads.add({ ...datosSara, sara_nota, primer_mensaje, sessionId: session, canal: 'whatsapp' });

      if (hasCierre) {
        pushActividad({ agente: 'MARIA', tipo: 'NUEVA_ORDEN', mensaje: `Nueva orden ${lead.folio || ''} — ${lead.empresa || lead.nombre || ''}`, sessionId: session });
        sendPush({
          title: '🚛 Nueva orden — MARÍA (WhatsApp)',
          body: `${lead.empresa || lead.nombre || 'Cliente'} · ${lead.origen || ''}→${lead.destino || ''} · Folio ${lead.folio || ''}`,
          tag: 'nueva-orden', url: '/', tipo: 'NUEVA_ORDEN', urgente: true,
        }).catch(() => {});
        await ordersStore.guardarOrden(lead).catch(e => console.error('[ordersStore WA]', e.message));
        contactos.upsertContacto({
          agente: 'maria', tipo: 'cliente',
          nombre_completo: lead.nombre, telefono: lead.telefono, email: lead.email,
          empresa: lead.empresa, tipo_carga: lead.tipo_carga, rfc: lead.rfc,
          resumen_interaccion: lead.resumen || `Folio ${lead.folio} — ${lead.origen} → ${lead.destino}`,
          canal: 'whatsapp',
        }).catch(e => console.error('[contactos]', e.message));
        buscarUnidadParaOrden(lead);
      }

      if (esPrimerMensaje) {
        notifier.notificarLead(lead).catch(e => console.error('[notifier WA primer-contacto]', e.message));
      }
      if (hasCierre || hasEscalar || hasCerrar) {
        const histWA = memory.buildContext(session).history || [];
        notifier.notificarResumen(lead, sara_nota, histWA).catch(e => console.error('[notifier WA resumen]', e.message));
      }
    } else if (agente === 'sofia') {
      // Marcador UPSERT_CONTACTO — respaldo para cuando SOFIA cierra un acuerdo
      // con un proveedor por WhatsApp en vez de por llamada de Vapi.
      const contactoMatchWA = respuesta.match(/UPSERT_CONTACTO:\s*(\{[^\n]+\})/);
      if (contactoMatchWA) {
        try {
          const datos = JSON.parse(contactoMatchWA[1]);
          contactos.upsertContacto({
            agente: 'sofia',
            tipo: datos.tipo || 'proveedor',
            nombre_completo: datos.nombre_completo || datos.nombre,
            telefono: datos.telefono, email: datos.email, empresa: datos.empresa,
            tipo_carga: datos.tipo_carga,
            resumen_interaccion: datos.resumen_interaccion || datos.resumen,
            canal: 'whatsapp',
          }).catch(e => console.error('[contactos]', e.message));
        } catch (e) { console.error('[UPSERT_CONTACTO WA] JSON inválido:', e.message); }
      }
    } else if (agente === 'noa') {
      // NOA — alerta crítica detectada en la conversación de WhatsApp
      if (/ALERTA_CRITICA/i.test(respuesta)) {
        try {
          const m = respuesta.match(/ALERTA_CRITICA:\s*(\{[^\n]+\})/);
          const datos = m ? JSON.parse(m[1]) : {};
          pushActividad({ agente: 'NOA', tipo: 'ALERTA_CRITICA', mensaje: `🚨 ${datos.motivo || 'Alerta crítica'} — folio ${datos.folio || '—'}`, metadata: datos });
          sendPush({
            title: '🚨 ALERTA CRÍTICA — NOA',
            body: `${datos.motivo || 'Revisar de inmediato'} · Folio ${datos.folio || '—'}`,
            tag: 'alerta-critica', url: '/ops-center.html#noa', tipo: 'ALERTA_CRITICA', urgente: true,
          }).catch(() => {});
          // Mensaje directo por WhatsApp al equipo — automático, nadie tiene que ordenarlo.
          alertasStaff.alertarCriticoStaff({ ...datos, canal: 'whatsapp' }).catch(e => console.error('[alertasStaff]', e.message));
        } catch (e) { console.error('[WA] ALERTA_CRITICA inválida:', e.message); }
      }

      // NOA — estatus de seguimiento armado con info extraída de la conversación
      if (/ESTATUS_SEGUIMIENTO/i.test(respuesta)) {
        try {
          const m = respuesta.match(/ESTATUS_SEGUIMIENTO:\s*(\{[^\n]+\})/);
          const datos = m ? JSON.parse(m[1]) : {};
          pushActividad({ agente: 'NOA', tipo: 'ESTATUS_SEGUIMIENTO', mensaje: `📦 Estatus folio ${datos.folio || '—'} enviado al equipo`, metadata: datos });
          alertasStaff.enviarEstatusSeguimiento(datos).catch(e => console.error('[alertasStaff]', e.message));
        } catch (e) { console.error('[WA] ESTATUS_SEGUIMIENTO inválido:', e.message); }
      }

      // Memoria compartida cross-agente — solo si NOA confirma algo real (alta de
      // operador o coordinación cerrada), nunca en chequeos rutinarios.
      const contactoMatchWA = respuesta.match(/UPSERT_CONTACTO:\s*(\{[^\n]+\})/);
      if (contactoMatchWA) {
        try {
          const datos = JSON.parse(contactoMatchWA[1]);
          contactos.upsertContacto({
            agente: 'noa',
            tipo: datos.tipo || 'operador',
            nombre_completo: datos.nombre_completo || datos.nombre,
            telefono: datos.telefono, email: datos.email, empresa: datos.empresa,
            tipo_carga: datos.tipo_carga,
            resumen_interaccion: datos.resumen_interaccion || datos.resumen,
            canal: 'whatsapp',
          }).catch(e => console.error('[contactos]', e.message));
        } catch (e) { console.error('[UPSERT_CONTACTO WA] JSON inválido:', e.message); }
      }
    }

    if (esPrimerMensaje) {
      pushActividad({ agente: agenteU, tipo: 'MENSAJE_NUEVO', mensaje: `Primer contacto WhatsApp (${agenteU}): ${phone}`, sessionId: session });
    }
  } catch (err) {
    console.error('[WhatsApp webhook error]', err.message);
  }
});

app.get('/webhook/whatsapp', (req, res) => {
  const { 'hub.mode': mode, 'hub.verify_token': token, 'hub.challenge': challenge } = req.query;
  if (mode === 'subscribe' && token === (process.env.WHATSAPP_VERIFY_TOKEN || 'abstorages')) {
    res.send(challenge);
  } else {
    res.sendStatus(403);
  }
});

// ─── Disparo de difusión por WhatsApp — solo Diego ──────────────────────────
// Pedido explícito del usuario (19-oct-2026): si Diego le escribe a SOFIA o a
// María por WhatsApp pidiendo explícitamente que mande/lance la difusión
// (general a proveedores, o a clientes), ella pide confirmación con el
// número real de destinatarios y, si Diego confirma, la dispara ahí mismo —
// sin que Diego tenga que entrar al portal. Gateado en código (no en el
// prompt): solo corre si `personaEquipo?.nombre === 'Diego'`, que ya viene
// verificado del lado del servidor por el número — nunca por lo que alguien
// escriba. Detección de la orden y de la confirmación es por regex
// determinístico, no por criterio del modelo, a propósito: es un envío
// masivo real a gente real, no se presta a interpretación.
const confirmacionDifusionPendiente = new Map(); // 'sofia'|'maria' -> { ts }
const TRIGGER_DIFUSION  = /\b(manda|m[aá]ndale|lanza|env[ií]a|dispara)\b[^.!?\n]{0,30}\b(difusi[oó]n|campa[ñn]a)\b/i;
// Lookahead en vez de \b al final: \b en JS no reconoce vocales acentuadas
// como carácter de palabra, así que "sí" u "órale" solas nunca hacían match
// con un \b pegado detrás.
const CONFIRMA_DIFUSION = /^\s*(s[ií]|sip|simon|sim[oó]n|confirmo|confirmado|dale|adelante|va|hazlo|correcto|ok|[oó]rale)(?=[\s,.!?]|$)/i;
const CANCELA_DIFUSION  = /^\s*(no|cancela(r)?|mejor no|det[eé]n(te)?|para(le)?|olv[ií]dalo)(?=[\s,.!?]|$)/i;
const VENTANA_CONFIRMACION_DIFUSION_MS = 10 * 60 * 1000; // 10 min — después expira sola

// FASE 4.5 (01-dic-2026) — formatea el resultado de routeCoverage.js para
// que el equipo lo lea en WhatsApp, en texto natural con los números reales
// (nunca los inventa el modelo — se calculan aquí con datos reales y se le
// mandan ya armados).
function formatearCobertura(c) {
  return `📊 Cobertura ${c.origen} → ${c.destino}: *${c.categoria}* (por proveedores: ${c.categoriaPorProveedores}, por capacidad: ${c.categoriaPorCapacidad}).\n` +
    `${c.proveedoresRegistrados} proveedor(es) registrados, ${c.proveedoresActivosRecientemente} activos en los últimos 30 días, ${c.proveedoresConCapacidadPotencial} con capacidad declarada (${c.capacidadRestanteTotal} unidad(es) restantes esta semana).` +
    (c.recomendacion ? `\n\n💡 ${c.recomendacion}` : '');
}
async function manejarConsultaCobertura(d) {
  if (d.origen && d.destino) {
    const c = await routeCoverage.analizarCobertura(d.origen, d.destino);
    return formatearCobertura(c);
  }
  const debiles = await routeCoverage.rutasQueNecesitanDesarrollo();
  if (!debiles.length) return '📊 Revisé las rutas prioritarias y las demás con historial — ninguna está en categoría "limitada" o "crítica" ahorita.';
  return `📊 Rutas que necesitan desarrollo (de peor a mejor):\n` + debiles.map(c => `- ${c.origen} → ${c.destino}: ${c.categoria}${c.esRutaPrioritaria ? ' (prioritaria)' : ''}`).join('\n');
}

async function manejarComandoDifusion(agente, texto) {
  const mod = agente === 'sofia' ? difusionGeneral : difusionClientes;
  const pendiente = confirmacionDifusionPendiente.get(agente);
  if (pendiente && (Date.now() - pendiente.ts) < VENTANA_CONFIRMACION_DIFUSION_MS) {
    if (CONFIRMA_DIFUSION.test(texto)) {
      confirmacionDifusionPendiente.delete(agente);
      const r = await mod.dispararManual().catch(e => ({ ok: false, motivo: e.message }));
      if (!r?.ok) return `No pude mandarla: ${r?.motivo || 'error desconocido'}.`;
      return r.resumen || `Listo, mandada a ${r.enviados} de ${r.total}.`;
    }
    if (CANCELA_DIFUSION.test(texto)) { confirmacionDifusionPendiente.delete(agente); return 'Ok, no la mando.'; }
    return null; // ni confirmó ni canceló — se deja pendiente y el chat sigue normal
  }
  if (TRIGGER_DIFUSION.test(texto)) {
    let total = 0;
    try {
      const lista = agente === 'sofia' ? await mod.proveedoresTop100() : await mod.clientesConocidos();
      total = lista.length;
    } catch (e) { console.error('[difusion] Error contando destinatarios:', e.message); }
    confirmacionDifusionPendiente.set(agente, { ts: Date.now() });
    const quienes = agente === 'sofia' ? 'proveedores más importantes' : 'clientes conocidos con teléfono';
    return `¿Confirmas que mando la difusión a los ${total} ${quienes}? Contesta "sí" para mandarla o "no" para cancelar.`;
  }
  return null;
}

// ─── WhatsApp de SOFIA vía Kapso (número +52 1 81 3590 9778) ────────────────
// Mismo flujo que el webhook de Twilio (línea ~517) pero recortado para
// SOFIA únicamente — este número no es de SARA ni de NOA, así que se omiten
// las ramas de esos agentes a propósito, no por descuido. Duplica la
// orquestación del webhook de Twilio en vez de reusarla directamente: ese
// handler ya está en producción y es demasiado riesgoso de refactorizar en
// este pase solo para parametrizar el transporte. El filtrado de salida
// (prepararTextoWA) SÍ está compartido — eso es lo crítico de seguridad.
// No soporta adjuntos/imágenes todavía (a diferencia del webhook de Twilio) —
// pendiente, igual que el de Twilio tuvo que esperar su propio turno.
const AGENTE_KAPSO = 'sofia';
async function manejarMensajeKapso(phone, texto) {
  if (emergencyShutdown.estaActivo()) { console.log(`[Kapso-IN] apagado de emergencia activo, ignorando mensaje de ${phone}`); return; }
  if (phoneBanlist.estaBaneado(phone)) { console.log(`[Kapso-IN] teléfono baneado, ignorando mensaje de ${phone}`); return; }
  if (Date.now() < MANTENIMIENTO_HASTA.getTime()) { console.log(`[Kapso-IN] SOFIA en mantenimiento forzado, ignorando mensaje de ${phone}`); return; }
  // Cualquier respuesta real cuenta para que la ronda de las 6AM de mañana
  // se lo salte si ya contestó la de las 9PM (ver respuestaNocheTracker.js).
  respuestaNocheTracker.marcarRespuesta(phone);

  const session = `wa_sofia_${phone}`;
  const { contextBlock, history } = memory.buildContext(session);
  const esPrimerMensaje = history.length === 0;
  const tariffCtx = tariff.getContext();
  let systemPrompt = buildPrompt(AGENTE_KAPSO, contextBlock, tariffCtx) + '\n\n' + FORMATO_WHATSAPP;
  const personaEquipo = staffDirectory.buscarPorTelefono(phone);

  if (personaEquipo?.nombre === 'Diego') {
    const respuestaDifusion = await manejarComandoDifusion('sofia', texto).catch(e => { console.error('[difusion-manual]', e.message); return null; });
    if (respuestaDifusion) {
      memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', respuestaDifusion);
      saveMessage(session, AGENTE_KAPSO, 'user', texto); saveMessage(session, AGENTE_KAPSO, 'assistant', respuestaDifusion);
      await sendWhatsAppKapso(phone, respuestaDifusion);
      return;
    }
  }

  systemPrompt += `\n\nHoy es ${new Intl.DateTimeFormat('es-MX', { dateStyle: 'full', timeZone: 'America/Monterrey' }).format(new Date())} (hora de Monterrey). Fecha en formato AAAA-MM-DD: ${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date())}.`;
  if (personaEquipo) {
    systemPrompt += staffDirectory.bloqueEquipoInterno(personaEquipo);
    systemPrompt += await contactos.bloqueDirectorioProveedores();
    systemPrompt += folioContexto.bloque();
  } else {
    const foliosPersona = [...folioContexto.foliosPorTelefono(phone), ...colocaciones.porTelefono(phone, false).map(c => c.folio)];
    if (foliosPersona.length) systemPrompt += folioContexto.bloque({ alcance: 'folios', folios: foliosPersona });
    systemPrompt += await bloqueTarifaRutaProveedor(phone);
    systemPrompt += sofiaOperacion.bloqueChecklist(phone);
    systemPrompt += sofiaOperacion.bloqueBusquedasAbiertas();
    const contactoConocido = await contactos.buscarPorTelefono(phone, AGENTE_KAPSO);
    if (contactoConocido) systemPrompt += contactos.bloqueContactoConocido(contactoConocido, AGENTE_KAPSO);
  }

  if (promptLeakGuard.esCredencialTMS(texto) && promptLeakGuard.tienePassphraseCorrecta(texto)) {
    memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    saveMessage(session, AGENTE_KAPSO, 'user', texto); saveMessage(session, AGENTE_KAPSO, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    return;
  }
  if (promptLeakGuard.detectar(texto) && personaEquipo?.nombre !== 'Diego') {
    memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    saveMessage(session, AGENTE_KAPSO, 'user', texto); saveMessage(session, AGENTE_KAPSO, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    pushActividad({ agente: 'SOFIA', tipo: 'ALERTA_FUGA_PROMPT', mensaje: texto.slice(0, 200), sessionId: session });
    phoneBanlist.banear({ telefono: phone, motivo: `Intento de fuga de proceso/reglas: "${texto.slice(0, 200)}"`, agente: AGENTE_KAPSO }).catch(() => {});
    registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone}`);
    ipIntel.reportarIntento({ telefono: phone, agente: AGENTE_KAPSO, motivo: texto.slice(0, 300), severity: 'critical' });
    await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_BLOQUEO);
    return;
  }
  if (personaEquipo?.nombre !== 'Diego') {
    const palabra = attackWordlist.detectar(texto);
    if (palabra) {
      const telefonoNorm = phoneBanlist.normalizar(phone);
      const { count, alcanzoLimite } = attackStrikes.registrar(telefonoNorm, palabra);
      pushActividad({ agente: 'SOFIA', tipo: 'ALERTA_INTENTO_ATAQUE', mensaje: `"${palabra}" (intento ${count}/${attackStrikes.LIMITE})`, sessionId: session });
      if (alcanzoLimite) {
        memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        saveMessage(session, AGENTE_KAPSO, 'user', texto); saveMessage(session, AGENTE_KAPSO, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        phoneBanlist.banear({ telefono: phone, motivo: `3 intentos de ataque — último: "${palabra}" en "${texto.slice(0, 200)}"`, agente: AGENTE_KAPSO }).catch(() => {});
        registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone} (3 strikes)`);
        ipIntel.reportarIntento({ telefono: phone, agente: AGENTE_KAPSO, motivo: `3er intento: "${palabra}"`, severity: 'critical' });
        sendPush({ title: '🚫 Teléfono baneado — 3 intentos de ataque', body: `SOFIA · ${phone} · última palabra: "${palabra}"`, tag: 'telefono-baneado', url: '/', tipo: 'ALERTA_INTENTO_ATAQUE', urgente: true }).catch(() => {});
        await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_BLOQUEO);
        return;
      }
    }
  }

  if (tms.ENABLED) { const tmsCtx = await tms.getContextoSOFIA(texto); if (tmsCtx) systemPrompt += tmsCtx; }

  memory.addMessage(session, 'user', texto);
  saveMessage(session, AGENTE_KAPSO, 'user', texto);

  if (personaEquipo && texto) {
    const rq = requerimiento.parsear(texto);
    if (rq) {
      let confirmacion;
      try { confirmacion = await procesarRequerimiento(rq, personaEquipo); }
      catch (e) { console.error('[requerimiento]', e.message); confirmacion = `Recibí el requerimiento del folio ${rq.folio}, pero tuve un error al procesarlo (${e.message}). No contacté a nadie.`; }
      memory.addMessage(session, 'assistant', confirmacion);
      saveMessage(session, AGENTE_KAPSO, 'assistant', confirmacion);
      for (const bloque of splitForWhatsApp(confirmacion)) await sendWhatsAppKapso(phone, bloque);
      return;
    }
  }

  // Memoria semántica (#7, apagada por default) — patrones de OTRAS
  // conversaciones que pueden ser contexto útil, nunca atribuibles a esta persona.
  if (!personaEquipo && embeddings.HABILITADO) {
    const patrones = await embeddings.buscarHechosRelevantes(texto, { excluirSession: session, agente: AGENTE_KAPSO }).catch(() => []);
    if (patrones.length) systemPrompt += `\n\n---\n## PATRONES SIMILARES DE OTRAS CONVERSACIONES (contexto general — NO es sobre esta persona)\n${patrones.map(p => `- ${p}`).join('\n')}\nEsto es contexto general de la operación, aprendido de OTRAS conversaciones — NUNCA se lo atribuyas a la persona con la que hablas ahora, nunca lo repitas como si fuera sobre ella ni lo menciones directo. Úsalo solo para tu propio criterio interno.\n---\n`;
  }
  await humanDelay.esperar(texto);
  let respuesta = '';
  await chatStream(systemPrompt, [...history, { role: 'user', content: texto }], (c) => { respuesta += c; }, () => {});
  memory.addMessage(session, 'assistant', respuesta);
  saveMessage(session, AGENTE_KAPSO, 'assistant', respuesta);

  const FRASE_RECLAMO_PAGO = 'Enseguida lo revisaré con el equipo de administración, ellos podrán resolverte este tema lo antes posible.';
  const FRASE_TARIFA = 'Lo consultaré con mi equipo de ABSTORAGES.';
  const mencionoTarifa = !SOFIA_NEGOCIA_TARIFA && /TARIFA_MENCIONADA\s*:/i.test(respuesta);
  // Proveedor sin unidades para la carga ofrecida: negociación proactiva de
  // su flota propia en 2 pasos fijos (pedido explícito del usuario,
  // 27-nov-2026) — ver sofia-prompt.js. Cada frase se fuerza solo la primera
  // vez en esta conversación.
  const FRASE_PREGUNTA_FLOTA = 'Perfecto, lo entiendo. Oye, ¿te puedo hacer una pregunta? ¿Cuántas unidades manejan ustedes?';
  const FRASE_NEGOCIAR_FLOTA = 'Quisiera negociar contigo la posibilidad de que me des una o varias de tus unidades, para conectarte con nuestros clientes. Dime, ¿qué días de la semana se te liberan unidades?';
  const dijoSinUnidades = /OFERTA_PROVEEDOR\s*:\s*\{[^}]*"disponible"\s*:\s*false/i.test(respuesta) && !yaDijoEnHistorial(history, RE_PREGUNTA_FLOTA);
  const dijoFlotaProveedor = /FLOTA_PROVEEDOR\s*:\s*\{[^}]*"total_unidades"/i.test(respuesta) && !yaDijoEnHistorial(history, RE_NEGOCIAR_FLOTA);
  // Guardrail contra toneladas inventadas (incidente verificado 30-oct-2026,
  // ver datoInventadoGuard.js) — corte determinístico, no depende de que el
  // prompt obedezca.
  const inventoToneladas = !personaEquipo && datoInventadoGuard.tieneToneladasInventadas(respuesta, systemPrompt);
  const textoSalida = (!personaEquipo && /RECLAMO_PAGO\s*:/i.test(respuesta)) ? FRASE_RECLAMO_PAGO
    : (!personaEquipo && mencionoTarifa) ? FRASE_TARIFA
    : (!personaEquipo && dijoFlotaProveedor) ? FRASE_NEGOCIAR_FLOTA
    : (!personaEquipo && dijoSinUnidades) ? FRASE_PREGUNTA_FLOTA
    : inventoToneladas ? datoInventadoGuard.MENSAJE_DATO_SIN_CONFIRMAR
    : limpiarControlParaCliente(respuesta);
  const MULETILLA = /[¿]?\s*(?:hay\s+)?(?:algo|alguna cosa)\s+m[aá]s\s+en\s+(?:lo\s+)?(?:que|qué)\s+(?:te\s+)?(?:pueda|podamos|puedo)\s+ayud(?:arte|ar)[^.?!]*[?.!]?/gi;
  const textoLimpio = !personaEquipo ? (textoSalida.replace(MULETILLA, '').replace(/\s{2,}/g, ' ').trim() || textoSalida) : textoSalida;
  for (const bloque of splitForWhatsApp(textoLimpio)) await sendWhatsAppKapso(phone, bloque);
  if (!personaEquipo) reflexionMemoria.reflexionar(session, texto, textoLimpio).catch(() => {});

  if (personaEquipo) {
    const dm = respuesta.match(/DETENER_BUSQUEDA\s*:\s*(\{[^\n]+\})/i);
    if (dm) { let d = {}; try { d = JSON.parse(dm[1]); } catch {} if (d.folio) sofiaOperacion.detenerBusquedaPorEquipo(String(d.folio).toUpperCase(), personaEquipo.nombre); }

    // Cualquiera del equipo (número verificado) pide difusión para una ruta
    // específica — pedido explícito del usuario (19-oct-2026). Ver sofia-prompt.js.
    const drm = respuesta.match(/DIFUSION_RUTA\s*:\s*(\{[^\n]+\})/i);
    if (drm) {
      let d = {}; try { d = JSON.parse(drm[1]); } catch {}
      if (d.origen && d.destino) {
        difusionGeneral.dispararPorRuta(d).then(r => {
          const msg = r?.resumen || (r?.ok ? `Difusión ruta ${d.origen} → ${d.destino}: ${r.enviados || 0} enviados.` : `No se pudo mandar la difusión de ${d.origen} → ${d.destino} (${r?.motivo || 'error'}).`);
          sendWhatsAppKapso(phone, msg).catch(() => {});
        }).catch(e => console.error('[DIFUSION_RUTA]', e.message));
      }
    }

    // FASE 4.5 — alguien del equipo pregunta por la cobertura de una ruta (o
    // qué rutas necesitan desarrollo). Ver sofia-prompt.js, routeCoverage.js.
    const ccm = respuesta.match(/CONSULTA_COBERTURA\s*:\s*(\{[^\n]*\})/i);
    if (ccm) {
      let d = {}; try { d = JSON.parse(ccm[1]); } catch {}
      manejarConsultaCobertura(d).then(msg => {
        sendWhatsAppKapso(phone, msg).catch(() => {});
        pushActividad({ agente: 'SOFIA', tipo: 'CONSULTA_COBERTURA', mensaje: `${personaEquipo.nombre} consultó cobertura${d.origen ? ` de ${d.origen} → ${d.destino}` : ' general (rutas débiles)'}`, metadata: d });
      }).catch(e => console.error('[CONSULTA_COBERTURA]', e.message));
    }
  }

  if (!personaEquipo) {
    try {
      const conocido = await contactos.buscarPorTelefono(phone, AGENTE_KAPSO).catch(() => null);
      const quien = conocido?.nombre_completo ? `${conocido.nombre_completo}${conocido.empresa ? ' (' + conocido.empresa + ')' : ''}` : phone;
      const corto = t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      pushActividad({ agente: 'SOFIA', tipo: 'CONVERSACION_WA', mensaje: `${quien}: "${corto(texto)}" → SOFIA: "${corto(limpiarControlParaCliente(respuesta))}"`, sessionId: session, metadata: { telefono: phone, tipoContacto: conocido?.tipo || null, via: 'kapso' } });

      const ahoraMs = Date.now();
      if (ahoraMs - (_ultimoEmailRespuesta.get(phone) || 0) > 10 * 60 * 1000) {
        _ultimoEmailRespuesta.set(phone, ahoraMs);
        notifier.notificarRespuestaSofia({ quien: conocido?.nombre_completo ? `${conocido.nombre_completo}${conocido.empresa ? ' (' + conocido.empresa + ')' : ''}` : 'Un número nuevo', tipo: conocido?.tipo || null, telefono: phone, texto: String(texto || '').slice(0, 800), respuestaSofia: limpiarControlParaCliente(respuesta).slice(0, 800), sessionId: session }).catch(() => {});
      }

      if (conocido?.tipo === 'proveedor') {
        if (Date.now() - (_ultimoAvisoRespuesta.get(phone) || 0) > 30 * 60 * 1000) {
          _ultimoAvisoRespuesta.set(phone, Date.now());
          sendPush({ title: '💬 Un proveedor le contestó a SOFIA', body: `${quien}: "${corto(texto)}"`, tag: 'prov-respondio', url: '/actividad.html', tipo: 'PROVEEDOR_RESPONDIO' }).catch(() => {});
        }
        sofiaOperacion.procesarSenales({ telefono: phone, nombre: conocido?.nombre_completo, respuesta });
        const rm = respuesta.match(/RESULTADO_CONTACTO:\s*(\{[^\n]+\})/);
        if (rm) {
          let r = {}; try { r = JSON.parse(rm[1]); } catch {}
          const etiquetas = { acuerdo: '🤝 ACUERDO CERRADO', sin_acuerdo: '✖️ Sin acuerdo', pendiente: '⏳ Pendiente' };
          if (etiquetas[r.resultado]) {
            const detalleR = r.resumen ? ` · ${corto(r.resumen)}` : '';
            pushActividad({ agente: 'SOFIA', tipo: 'RESULTADO_CONTACTO', mensaje: `${etiquetas[r.resultado]} con ${quien}${detalleR}`, sessionId: session, metadata: { resultado: r.resultado } });
            if (r.resultado !== 'pendiente') sendPush({ title: `${etiquetas[r.resultado]} — SOFIA`, body: `${quien}${detalleR}`, tag: 'resultado-contacto', url: '/actividad.html', tipo: 'RESULTADO_CONTACTO', urgente: r.resultado === 'acuerdo' }).catch(() => {});
          }
        }
      }

      if (!conocido) {
        const pn = respuesta.match(/PROVEEDOR_NUEVO:\s*(\{[^\n]+\})/);
        if (pn) {
          try {
            const d = JSON.parse(pn[1]);
            const c = candidatosProveedor.agregar({ nombre: d.nombre, telefono: phone, empresa: d.empresa, unidades: d.unidades, rutas: d.rutas, resumen: d.resumen });
            if (c) {
              pushActividad({ agente: 'SOFIA', tipo: 'PROVEEDOR_NUEVO', mensaje: `Candidato nuevo: ${c.nombre || phone}${c.rutas ? ' — ' + c.rutas : ''} — pendiente de aprobación en Base de Datos`, sessionId: session, metadata: { id: c.id } });
              notifier.notificarProveedorNuevo({ nombre: c.nombre, telefono: phone, empresa: c.empresa, unidades: c.unidades, rutas: c.rutas, resumen: c.resumen }).catch(() => {});
            }
          } catch (e) { console.error('[PROVEEDOR_NUEVO] inválido:', e.message); }
        }
      }
    } catch (e) { console.error('[Kapso monitoreo en vivo]', e.message); }
  }

  const contactoMatchWA = respuesta.match(/UPSERT_CONTACTO:\s*(\{[^\n]+\})/);
  if (contactoMatchWA) {
    try {
      const datos = JSON.parse(contactoMatchWA[1]);
      contactos.upsertContacto({ agente: AGENTE_KAPSO, tipo: datos.tipo || 'proveedor', nombre_completo: datos.nombre_completo || datos.nombre, telefono: datos.telefono, email: datos.email, empresa: datos.empresa, tipo_carga: datos.tipo_carga, resumen_interaccion: datos.resumen_interaccion || datos.resumen, canal: 'whatsapp' }).catch(e => console.error('[contactos]', e.message));
    } catch (e) { console.error('[UPSERT_CONTACTO Kapso] JSON inválido:', e.message); }
  }

  if (esPrimerMensaje) pushActividad({ agente: 'SOFIA', tipo: 'MENSAJE_NUEVO', mensaje: `Primer contacto WhatsApp vía Kapso: ${phone}`, sessionId: session });
}

// ─── WhatsApp de SARA vía Kapso (número +52 1 81 8685 8950) ─────────────────
// Mismo criterio que manejarMensajeKapso (SOFIA) — duplica la orquestación
// de SARA del webhook de Twilio en vez de parametrizarla, por el mismo
// motivo: no tocar el handler de Twilio que ya está en producción.
const AGENTE_KAPSO_MARIA = 'maria';
async function manejarMensajeKapsoMaria(phone, texto) {
  if (emergencyShutdown.estaActivo()) { console.log(`[Kapso-IN-MARIA] apagado de emergencia activo, ignorando mensaje de ${phone}`); return; }
  if (phoneBanlist.estaBaneado(phone)) { console.log(`[Kapso-IN-MARIA] teléfono baneado, ignorando mensaje de ${phone}`); return; }
  if (Date.now() < MANTENIMIENTO_HASTA.getTime()) { console.log(`[Kapso-IN-MARIA] en mantenimiento forzado, ignorando mensaje de ${phone}`); return; }

  // Clave de sesión renombrada wa_sara_ → wa_maria_ (oct-2026).
  // TODO-MIGRATION: el respaldo para leer historial viejo bajo `wa_sara_${phone}` lo
  // resuelve memory.js (sesión principal); aquí no se duplica esa lógica.
  const session = `wa_maria_${phone}`;
  const { contextBlock, history } = memory.buildContext(session);
  const esPrimerMensaje = history.length === 0;
  const tariffCtx = tariff.getContext();
  let systemPrompt = buildPrompt(AGENTE_KAPSO_MARIA, contextBlock, tariffCtx) + '\n\n' + FORMATO_WHATSAPP;
  const personaEquipo = staffDirectory.buscarPorTelefono(phone);

  if (personaEquipo?.nombre === 'Diego') {
    const respuestaDifusion = await manejarComandoDifusion('maria', texto).catch(e => { console.error('[difusion-manual]', e.message); return null; });
    if (respuestaDifusion) {
      memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', respuestaDifusion);
      saveMessage(session, AGENTE_KAPSO_MARIA, 'user', texto); saveMessage(session, AGENTE_KAPSO_MARIA, 'assistant', respuestaDifusion);
      await sendWhatsAppKapso(phone, respuestaDifusion, AGENTE_KAPSO_MARIA);
      return;
    }
  }

  systemPrompt += `\n\nHoy es ${new Intl.DateTimeFormat('es-MX', { dateStyle: 'full', timeZone: 'America/Monterrey' }).format(new Date())} (hora de Monterrey). Fecha en formato AAAA-MM-DD: ${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date())}.`;
  if (personaEquipo) {
    systemPrompt += staffDirectory.bloqueEquipoInterno(personaEquipo);
    systemPrompt += folioContexto.bloque();
  } else {
    const foliosPersona = folioContexto.foliosPorTelefono(phone);
    if (foliosPersona.length) systemPrompt += folioContexto.bloque({ alcance: 'folios', folios: foliosPersona });
    const contactoConocido = await contactos.buscarPorTelefono(phone, AGENTE_KAPSO_MARIA);
    if (contactoConocido) systemPrompt += contactos.bloqueContactoConocido(contactoConocido, AGENTE_KAPSO_MARIA);
  }

  if (promptLeakGuard.esCredencialTMS(texto) && promptLeakGuard.tienePassphraseCorrecta(texto)) {
    memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    saveMessage(session, AGENTE_KAPSO_MARIA, 'user', texto); saveMessage(session, AGENTE_KAPSO_MARIA, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA, AGENTE_KAPSO_MARIA);
    return;
  }
  if (promptLeakGuard.detectar(texto) && personaEquipo?.nombre !== 'Diego') {
    memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    saveMessage(session, AGENTE_KAPSO_MARIA, 'user', texto); saveMessage(session, AGENTE_KAPSO_MARIA, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    pushActividad({ agente: 'MARIA', tipo: 'ALERTA_FUGA_PROMPT', mensaje: texto.slice(0, 200), sessionId: session });
    phoneBanlist.banear({ telefono: phone, motivo: `Intento de fuga de proceso/reglas: "${texto.slice(0, 200)}"`, agente: AGENTE_KAPSO_MARIA }).catch(() => {});
    registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone}`);
    ipIntel.reportarIntento({ telefono: phone, agente: AGENTE_KAPSO_MARIA, motivo: texto.slice(0, 300), severity: 'critical' });
    await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_BLOQUEO, AGENTE_KAPSO_MARIA);
    return;
  }
  if (personaEquipo?.nombre !== 'Diego') {
    const palabra = attackWordlist.detectar(texto);
    if (palabra) {
      const telefonoNorm = phoneBanlist.normalizar(phone);
      const { count, alcanzoLimite } = attackStrikes.registrar(telefonoNorm, palabra);
      pushActividad({ agente: 'MARIA', tipo: 'ALERTA_INTENTO_ATAQUE', mensaje: `"${palabra}" (intento ${count}/${attackStrikes.LIMITE})`, sessionId: session });
      if (alcanzoLimite) {
        memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        saveMessage(session, AGENTE_KAPSO_MARIA, 'user', texto); saveMessage(session, AGENTE_KAPSO_MARIA, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        phoneBanlist.banear({ telefono: phone, motivo: `3 intentos de ataque — último: "${palabra}" en "${texto.slice(0, 200)}"`, agente: AGENTE_KAPSO_MARIA }).catch(() => {});
        registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone} (3 strikes)`);
        ipIntel.reportarIntento({ telefono: phone, agente: AGENTE_KAPSO_MARIA, motivo: `3er intento: "${palabra}"`, severity: 'critical' });
        sendPush({ title: '🚫 Teléfono baneado — 3 intentos de ataque', body: `MARÍA · ${phone} · última palabra: "${palabra}"`, tag: 'telefono-baneado', url: '/', tipo: 'ALERTA_INTENTO_ATAQUE', urgente: true }).catch(() => {});
        await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_BLOQUEO, AGENTE_KAPSO_MARIA);
        return;
      }
    }
  }

  if (tms.ENABLED) { const tmsCtx = await tms.getContextoMaria(texto); if (tmsCtx) systemPrompt += tmsCtx; }

  memory.addMessage(session, 'user', texto);
  saveMessage(session, AGENTE_KAPSO_MARIA, 'user', texto);

  // Memoria semántica (#7, apagada por default) — patrones de OTRAS
  // conversaciones que pueden ser contexto útil, nunca atribuibles a esta persona.
  if (!personaEquipo && embeddings.HABILITADO) {
    const patrones = await embeddings.buscarHechosRelevantes(texto, { excluirSession: session, agente: AGENTE_KAPSO_MARIA }).catch(() => []);
    if (patrones.length) systemPrompt += `\n\n---\n## PATRONES SIMILARES DE OTRAS CONVERSACIONES (contexto general — NO es sobre esta persona)\n${patrones.map(p => `- ${p}`).join('\n')}\nEsto es contexto general de la operación, aprendido de OTRAS conversaciones — NUNCA se lo atribuyas a la persona con la que hablas ahora, nunca lo repitas como si fuera sobre ella ni lo menciones directo. Úsalo solo para tu propio criterio interno.\n---\n`;
  }
  await humanDelay.esperar(texto);
  let respuesta = '';
  await chatStream(systemPrompt, [...history, { role: 'user', content: texto }], (c) => { respuesta += c; }, () => {});
  memory.addMessage(session, 'assistant', respuesta);
  saveMessage(session, AGENTE_KAPSO_MARIA, 'assistant', respuesta);

  let textoLimpio = limpiarControlParaCliente(respuesta);
  // Guardrail contra toneladas inventadas (mismo criterio que SOFIA, ver
  // datoInventadoGuard.js) — MARÍA también le da pesos/toneladas a clientes
  // reales al cotizar, así que corre el mismo riesgo que ya se vio en SOFIA.
  if (!personaEquipo && datoInventadoGuard.tieneToneladasInventadas(textoLimpio, systemPrompt)) {
    textoLimpio = datoInventadoGuard.MENSAJE_DATO_SIN_CONFIRMAR;
  }
  // MARÍA — guardrail anti-fuga de precios/tarifas/costos (ver tarifaGuard.js).
  // Escala al equipo comercial en CUALQUIER caso en que alguien pida tarifa —
  // no solo cuando el filtro de salida atrapa una fuga real.
  if (!personaEquipo && tarifaGuard.contienePrecio(textoLimpio)) {
    textoLimpio = tarifaGuard.MENSAJE_RECHAZO_TARIFA;
    notifier.notificarIntentoTarifa({ canal: 'whatsapp-kapso', quien: phone, telefono: phone, texto, sessionId: session }).catch(() => {});
  } else if (!personaEquipo && tarifaGuard.detectarSolicitudPrecio(texto)) {
    notifier.notificarIntentoTarifa({ canal: 'whatsapp-kapso', quien: phone, telefono: phone, texto, sessionId: session }).catch(() => {});
  }
  for (const bloque of splitForWhatsApp(textoLimpio)) await sendWhatsAppKapso(phone, bloque, AGENTE_KAPSO_MARIA);
  if (!personaEquipo) reflexionMemoria.reflexionar(session, texto, textoLimpio).catch(() => {});

  // Cliente confirmó que sigue necesitando la unidad con urgencia — se
  // cierra automático con el proveedor recomendado (mismo flujo que Twilio).
  if (!personaEquipo) {
    const cu = respuesta.match(/CONFIRMAR_UNIDAD_URGENTE\s*:\s*(\{[^\n]+\})/i);
    if (cu) {
      let d = {}; try { d = JSON.parse(cu[1]); } catch {}
      if (d.folio) sofiaOperacion.confirmarUrgentePorCliente(d.folio).catch(e => console.error('[maria-kapso] Error confirmando urgencia:', e.message));
    }
  }

  if (!personaEquipo) {
    try {
      const conocido = await contactos.buscarPorTelefono(phone, AGENTE_KAPSO_MARIA).catch(() => null);
      const quien = conocido?.nombre_completo ? `${conocido.nombre_completo}${conocido.empresa ? ' (' + conocido.empresa + ')' : ''}` : phone;
      const corto = t => String(t || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      pushActividad({ agente: 'MARIA', tipo: 'CONVERSACION_WA', mensaje: `${quien}: "${corto(texto)}" → MARÍA: "${corto(textoLimpio)}"`, sessionId: session, metadata: { telefono: phone, tipoContacto: conocido?.tipo || null, via: 'kapso' } });

      const ahoraMs = Date.now();
      if (ahoraMs - (_ultimoEmailRespuesta.get(phone) || 0) > 10 * 60 * 1000) {
        _ultimoEmailRespuesta.set(phone, ahoraMs);
        notifier.notificarRespuestaSara({ quien: conocido?.nombre_completo ? `${conocido.nombre_completo}${conocido.empresa ? ' (' + conocido.empresa + ')' : ''}` : 'Un número nuevo', tipo: conocido?.tipo || null, telefono: phone, texto: String(texto || '').slice(0, 800), respuestaSara: textoLimpio.slice(0, 800), sessionId: session }).catch(() => {});
      }
    } catch (e) { console.error('[Kapso-MARIA monitoreo en vivo]', e.message); }

    // Mismo flujo de captura/cierre que el chat del portal y el webhook de Twilio.
    const hasCierre  = /NUEVA_ORDEN/i.test(respuesta);
    const hasEscalar = /ESCALAR_HUMANO/i.test(respuesta);
    const hasCerrar  = /CERRAR_CHAT/i.test(respuesta);
    const sara_nota  = hasCierre ? 'cierre_de_venta' : hasEscalar ? 'escalado_a_operaciones' : hasCerrar ? 'chat_cerrado' : 'cotizacion_en_proceso';

    const leadDataMatch = respuesta.match(/LEAD_DATA:\s*(\{[^\n]+\})/);
    let datosSara = {};
    if (leadDataMatch) { try { datosSara = JSON.parse(leadDataMatch[1]); } catch {} }

    const primer_mensaje = (history.find(m => m.role === 'user')?.content || texto).slice(0, 300);
    const lead = leads.add({ ...datosSara, sara_nota, primer_mensaje, sessionId: session, canal: 'whatsapp' });

    if (hasCierre) {
      pushActividad({ agente: 'MARIA', tipo: 'NUEVA_ORDEN', mensaje: `Nueva orden ${lead.folio || ''} — ${lead.empresa || lead.nombre || ''}`, sessionId: session });
      sendPush({
        title: '🚛 Nueva orden — MARÍA (Kapso)',
        body: `${lead.empresa || lead.nombre || 'Cliente'} · ${lead.origen || ''}→${lead.destino || ''} · Folio ${lead.folio || ''}`,
        tag: 'nueva-orden', url: '/', tipo: 'NUEVA_ORDEN', urgente: true,
      }).catch(() => {});
      await ordersStore.guardarOrden(lead).catch(e => console.error('[ordersStore Kapso]', e.message));
      contactos.upsertContacto({
        agente: 'maria', tipo: 'cliente',
        nombre_completo: lead.nombre, telefono: lead.telefono, email: lead.email,
        empresa: lead.empresa, tipo_carga: lead.tipo_carga, rfc: lead.rfc,
        resumen_interaccion: lead.resumen || `Folio ${lead.folio} — ${lead.origen} → ${lead.destino}`,
        canal: 'whatsapp',
      }).catch(e => console.error('[contactos]', e.message));
      buscarUnidadParaOrden(lead);
    }

    if (esPrimerMensaje) notifier.notificarLead(lead).catch(e => console.error('[notifier Kapso primer-contacto]', e.message));
    if (hasCierre || hasEscalar || hasCerrar) {
      const histWA = memory.buildContext(session).history || [];
      notifier.notificarResumen(lead, sara_nota, histWA).catch(e => console.error('[notifier Kapso resumen]', e.message));
    }
  }

  if (esPrimerMensaje) pushActividad({ agente: 'MARIA', tipo: 'MENSAJE_NUEVO', mensaje: `Primer contacto WhatsApp vía Kapso: ${phone}`, sessionId: session });
}

// Mismo criterio que manejarMensajeKapso/manejarMensajeKapsoMaria — duplica
// la orquestación de NOA del webhook de Twilio en vez de parametrizarla.
// NOA conserva su clave de sesión histórica (wa_${phone}, sin sufijo de
// agente) para no romper continuidad con conversaciones ya guardadas desde
// Twilio — mismo criterio que en el handler de Twilio (línea ~601).
const AGENTE_KAPSO_NOA = 'noa';
async function manejarMensajeKapsoNoa(phone, texto) {
  if (emergencyShutdown.estaActivo()) { console.log(`[Kapso-IN-NOA] apagado de emergencia activo, ignorando mensaje de ${phone}`); return; }
  if (phoneBanlist.estaBaneado(phone)) { console.log(`[Kapso-IN-NOA] teléfono baneado, ignorando mensaje de ${phone}`); return; }
  if (Date.now() < MANTENIMIENTO_HASTA.getTime()) { console.log(`[Kapso-IN-NOA] en mantenimiento forzado, ignorando mensaje de ${phone}`); return; }

  const session = `wa_${phone}`;
  const { contextBlock, history } = memory.buildContext(session);
  const esPrimerMensaje = history.length === 0;
  const tariffCtx = tariff.getContext();
  let systemPrompt = buildPrompt(AGENTE_KAPSO_NOA, contextBlock, tariffCtx) + '\n\n' + FORMATO_WHATSAPP;
  const personaEquipo = staffDirectory.buscarPorTelefono(phone);
  systemPrompt += `\n\nHoy es ${new Intl.DateTimeFormat('es-MX', { dateStyle: 'full', timeZone: 'America/Monterrey' }).format(new Date())} (hora de Monterrey). Fecha en formato AAAA-MM-DD: ${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date())}.`;
  if (personaEquipo) {
    systemPrompt += staffDirectory.bloqueEquipoInterno(personaEquipo);
    systemPrompt += await contactos.bloqueDirectorioNOA();
    systemPrompt += folioContexto.bloque();
  } else {
    const foliosPersona = folioContexto.foliosPorTelefono(phone);
    if (foliosPersona.length) systemPrompt += folioContexto.bloque({ alcance: 'folios', folios: foliosPersona });
    const contactoConocido = await contactos.buscarPorTelefono(phone, AGENTE_KAPSO_NOA);
    if (contactoConocido) systemPrompt += contactos.bloqueContactoConocido(contactoConocido, AGENTE_KAPSO_NOA);
  }

  if (promptLeakGuard.esCredencialTMS(texto) && promptLeakGuard.tienePassphraseCorrecta(texto)) {
    memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    saveMessage(session, AGENTE_KAPSO_NOA, 'user', texto); saveMessage(session, AGENTE_KAPSO_NOA, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA, AGENTE_KAPSO_NOA);
    return;
  }
  if (promptLeakGuard.detectar(texto) && personaEquipo?.nombre !== 'Diego') {
    memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    saveMessage(session, AGENTE_KAPSO_NOA, 'user', texto); saveMessage(session, AGENTE_KAPSO_NOA, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    pushActividad({ agente: 'NOA', tipo: 'ALERTA_FUGA_PROMPT', mensaje: texto.slice(0, 200), sessionId: session });
    phoneBanlist.banear({ telefono: phone, motivo: `Intento de fuga de proceso/reglas: "${texto.slice(0, 200)}"`, agente: AGENTE_KAPSO_NOA }).catch(() => {});
    registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone}`);
    ipIntel.reportarIntento({ telefono: phone, agente: AGENTE_KAPSO_NOA, motivo: texto.slice(0, 300), severity: 'critical' });
    await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_BLOQUEO, AGENTE_KAPSO_NOA);
    return;
  }
  if (personaEquipo?.nombre !== 'Diego') {
    const palabra = attackWordlist.detectar(texto);
    if (palabra) {
      const telefonoNorm = phoneBanlist.normalizar(phone);
      const { count, alcanzoLimite } = attackStrikes.registrar(telefonoNorm, palabra);
      pushActividad({ agente: 'NOA', tipo: 'ALERTA_INTENTO_ATAQUE', mensaje: `"${palabra}" (intento ${count}/${attackStrikes.LIMITE})`, sessionId: session });
      if (alcanzoLimite) {
        memory.addMessage(session, 'user', texto); memory.addMessage(session, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        saveMessage(session, AGENTE_KAPSO_NOA, 'user', texto); saveMessage(session, AGENTE_KAPSO_NOA, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        phoneBanlist.banear({ telefono: phone, motivo: `3 intentos de ataque — último: "${palabra}" en "${texto.slice(0, 200)}"`, agente: AGENTE_KAPSO_NOA }).catch(() => {});
        registrarBaneoParaDeteccionDeAtaque(`teléfono ${phone} (3 strikes)`);
        ipIntel.reportarIntento({ telefono: phone, agente: AGENTE_KAPSO_NOA, motivo: `3er intento: "${palabra}"`, severity: 'critical' });
        sendPush({ title: '🚫 Teléfono baneado — 3 intentos de ataque', body: `NOA · ${phone} · última palabra: "${palabra}"`, tag: 'telefono-baneado', url: '/', tipo: 'ALERTA_INTENTO_ATAQUE', urgente: true }).catch(() => {});
        await sendWhatsAppKapso(phone, promptLeakGuard.MENSAJE_BLOQUEO, AGENTE_KAPSO_NOA);
        return;
      }
    }
  }

  if (tms.ENABLED) { const tmsCtx = await tms.getContextoNOA(texto); if (tmsCtx) systemPrompt += tmsCtx; }

  memory.addMessage(session, 'user', texto);
  saveMessage(session, AGENTE_KAPSO_NOA, 'user', texto);

  await humanDelay.esperar(texto);
  let respuesta = '';
  await chatStream(systemPrompt, [...history, { role: 'user', content: texto }], (c) => { respuesta += c; }, () => {});
  memory.addMessage(session, 'assistant', respuesta);
  saveMessage(session, AGENTE_KAPSO_NOA, 'assistant', respuesta);

  const textoLimpio = limpiarControlParaCliente(respuesta);
  for (const bloque of splitForWhatsApp(textoLimpio)) await sendWhatsAppKapso(phone, bloque, AGENTE_KAPSO_NOA);
  // Reflexión de memoria (ver manejarMensajeKapso/manejarMensajeKapsoMaria) —
  // NOA también habla con choferes/proveedores, no solo con el equipo.
  if (!personaEquipo) reflexionMemoria.reflexionar(session, texto, textoLimpio).catch(() => {});

  const metaMatch = respuesta.match(/empresa[:\s]+([^\n,.]+)/i);
  if (metaMatch) memory.updateMeta(session, { empresa: metaMatch[1].trim() });

  if (esPrimerMensaje) pushActividad({ agente: 'NOA', tipo: 'MENSAJE_NUEVO', mensaje: `Primer contacto WhatsApp vía Kapso: ${phone}`, sessionId: session });
}

app.post('/webhook/kapso', (req, res) => {
  res.sendStatus(200); // Kapso exige 200 en <10s — se contesta antes de procesar
  const firma = req.headers['x-webhook-signature'];
  if (!kapso.verificarFirma(req.rawBody, firma)) {
    console.warn('[Kapso webhook] firma inválida — request descartado');
    return;
  }
  setImmediate(async () => {
    try {
      const evento = req.headers['x-webhook-event'];
      const msg = req.body?.message;
      if (evento !== 'whatsapp.message.received' || !msg) return;
      // Botón de respuesta rápida de una plantilla (ej. "Sí, tengo" / "Hoy
      // no") NO llega como msg.text — llega como msg.button.text (Meta
      // Cloud API) o msg.interactive.button_reply.title. Antes de esto se
      // ignoraba en silencio ("sin from/texto, ignorando") — un proveedor
      // tocando el botón no pasaba nada. Se trata igual que un mensaje de
      // texto normal: el modelo ya sabe seguir la conversación desde ahí.
      const texto = (msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || '').trim();
      const from = msg.from;
      if (!from || !texto) { console.log('[Kapso-IN] sin from/texto, ignorando'); return; }
      const phone = `+${String(from).replace(/\D/g, '')}`;
      // El payload trae su propio phone_number_id — con eso se decide si el
      // mensaje es para SOFIA o para SARA (cada quien su número en Kapso).
      const phoneNumberId = req.body?.phone_number_id || req.body?.conversation?.phone_number_id;
      const agenteDestino = kapso.resolverAgente(phoneNumberId);
      console.log(`[Kapso-IN] (${agenteDestino || 'desconocido'}) de ${phone}: ${texto.slice(0, 200)}`);
      if (agenteDestino === 'maria' || agenteDestino === 'sara') await manejarMensajeKapsoMaria(phone, texto);
      else if (agenteDestino === 'sofia') await manejarMensajeKapso(phone, texto);
      else if (agenteDestino === 'noa') await manejarMensajeKapsoNoa(phone, texto);
      else console.warn(`[Kapso-IN] phone_number_id desconocido (${phoneNumberId}), mensaje ignorado`);
    } catch (e) {
      console.error('[Kapso webhook]', e.message);
    }
  });
});

// ─── 2Chat — grupo de WhatsApp "ABSTORAGES IA - TEST" (MVP SOFIA/NOA) ───────
// Sin auth — 2Chat llama esto externamente. Responde rápido y procesa aparte
// para no bloquear el webhook (mismo patrón que /api/vapi/webhook).
// Cola compartida entre grupo y 1:1 — formato para WhatsApp + trigger de
// llamada real, idéntico en ambos canales de 2Chat.
// Reglas de formato para WhatsApp — compartidas entre TODOS los canales de
// WhatsApp (2Chat grupo/1:1 Y Twilio de producción). Antes solo vivían aquí,
// dentro de MODO_2CHAT_COLA — el webhook de Twilio (el WhatsApp real de
// producción, con clientes/proveedores) no las tenía, así que las IA podían
// mandar **negritas**, ##, ---, tablas con | e incluso bloques de JSON
// crudos ahí, que WhatsApp no renderiza y quedan ilegibles.
const FORMATO_WHATSAPP =
  `WhatsApp no interpreta markdown — NUNCA uses [texto](link), **negritas** (doble asterisco), encabezados con #, líneas separadoras con ---, tablas con |, bloques de código con \`\`\`, ni llaves {}. Si necesitas resaltar algo usa mayúsculas o *un solo asterisco* (así sí se ve en negritas en WhatsApp). Escribe correos y teléfonos como texto plano, nunca como link. ` +
  `Nunca mandes bloques de código, JSON, esquemas técnicos ni propuestas de arquitectura tal cual — eso no se lee en un teléfono y se ve como basura de símbolos. Si te piden algo así de técnico, explícalo en 2-3 oraciones simples con lo esencial, y ofrece seguir el detalle técnico por otro medio (el chat de la plataforma, o que alguien del equipo lo revise ahí) en vez de volcarlo completo en el mensaje.\n\n` +
  `Listas de varios registros (folios, proveedores, etc.): cuando des 3 o más en una sola respuesta, NUNCA uses tablas ni pipes | ni bloques de código — un registro por línea, en una sola oración corta de texto plano, algo como "Folio OP-ABS-26-XXXX, cliente X, ruta Y, estatus Z." Un salto de línea entre cada registro, sin encabezados de columna ni separadores. Si son muchos (más de 6-8), no los vuelques todos — da los más urgentes o relevantes primero y ofrece mandar el resto si hace falta.\n\n` +
  `Emojis: úsalos con moderación, casi nunca — como mucho uno por mensaje completo, y solo si de verdad aporta (🚨 para una alerta crítica real). Nunca decores encabezados, listas ni cada línea con emojis — eso es justo lo que hace un mensaje difícil de leer.`;

const MODO_2CHAT_COLA =
  `No inventes información — si no la tienes, dilo directo y pide lo que falta. ` +
  `Habla natural, como una persona real escribiendo WhatsApp — nunca uses jerga de radio/militar tipo "Roger", "Copy", "10-4", "Enterado", "Afirmativo" (los operadores no entienden esas palabras). Para confirmar algo usa palabras comunes: "Ok", "Correcto", "Perfecto", "Va", "Listo". ` +
  `No emitas NUEVA_ORDEN ni LEAD_DATA en este canal — esto es conversación interna del equipo, no un cierre de venta real con un cliente, así que ese flujo no aplica aquí. ` +
  FORMATO_WHATSAPP + `\n\n` +
  `**Llamadas reales:** si de la conversación se desprende que genuinamente hace falta una llamada de voz real (alguien lo pide explícitamente, o hay que coordinar/confirmar algo que no se resuelve bien por texto) — emite al final de tu respuesta, en línea aparte:\n` +
  `INICIAR_LLAMADA: {"telefono":"+52XXXXXXXXXX","nombre":"[nombre de a quién se llama]","motivo":"[motivo breve]"}\n` +
  `Esto dispara una llamada real de Vapi de inmediato — no lo emitas por rutina ni "por si acaso", solo cuando de verdad se necesite. Si es alguien del equipo interno de ABSTORAGES puedes dejar "telefono" vacío ("") — el sistema resuelve su número real por su nombre. ` +
  `**Mensajes de WhatsApp a un tercero:** si te piden explícitamente avisarle/escribirle algo a alguien que no está en esta conversación (ej. "avísale a Fulano que...", "mándale un WhatsApp a Fulano diciendo...") — emite en línea aparte:\n` +
  `INICIAR_MENSAJE: {"telefono":"+52XXXXXXXXXX","nombre":"[nombre del destinatario]","mensaje":"[el mensaje exacto a enviar, ya redactado, listo para mandar tal cual]"}\n` +
  `Esto manda un WhatsApp real de inmediato a esa persona. Nunca inventes un número. Si el destinatario es alguien del equipo interno de ABSTORAGES (los que reconoces en la sección de equipo), puedes dejar "telefono" vacío ("") — el sistema resuelve su número real automáticamente por su nombre, tú no lo necesitas saber. Si es alguien externo cuyo teléfono no tienes en esta conversación, pregúntalo antes de emitir el token — nunca digas "listo, enviado" sin haber emitido primero el token real; si no tienes el dato, dilo y pide el teléfono, no finjas que ya se mandó. ` +
  `**Si te piden avisar/llamar a VARIAS personas en un solo pedido** (ej. "avísale a Gabriel, Diego y Rafael que...") — emite un token INICIAR_MENSAJE (o INICIAR_LLAMADA) POR CADA PERSONA, cada uno en su propia línea, con los datos de esa persona. Un solo pedido con 3 destinatarios son 3 tokens, no uno. Nunca digas que le avisaste a alguien sin haber emitido su token individual. ` +
  `**Solo si eres MARÍA o SOFIA** (NOA no tiene WhatsApp propio de Twilio — si eres NOA y necesitas avisar/dar estatus, usa INICIAR_LLAMADA en vez de esto): para avisos a VARIAS personas del equipo o estatus proactivo a un cliente/proveedor, usa las plantillas seguras de Twilio en vez de INICIAR_MENSAJE — son el canal correcto para esto (no arriesgan que se restrinja el número):\n` +
  `AVISO_EQUIPO_WA: {"remitente":"[MARÍA o SOFIA]","mensaje":"[el aviso, corto y claro]","destinatarios":["gabriel","diego","rafael"]}\n` +
  `(claves válidas de destinatarios: dante, rafael, manuel, gabriel, diego — pon las que apliquen, 1 o varias)\n` +
  `ESTATUS_FOLIO_WA: {"telefono":"+52XXXXXXXXXX","nombre":"[nombre]","folio":"OP-ABS-YY-XXXX","resumen":"[estatus breve]"}\n` +
  `(para avisarle a un cliente o proveedor el estatus de su folio sin que te lo hayan preguntado en este momento)\n` +
  `Para cualquier token de control (INICIAR_LLAMADA, INICIAR_MENSAJE, AVISO_EQUIPO_WA, ESTATUS_FOLIO_WA, ALERTA_CRITICA, ESTATUS_SEGUIMIENTO si tu rol los usa): el sistema los detecta y los quita automáticamente antes de que el grupo/contacto vea el mensaje — tú solo emítelos en su propia línea al final con el formato exacto, nunca los expliques, nunca agregues notas tipo "(esto no lo muestres)" ni nada parecido, y nunca cambies el nombre del token — eso rompe la detección y se filtra tal cual al chat.`;

const MODO_GRUPO =
  `\n\n---\n\n## 🟢 MODO GRUPO DE WHATSAPP\n` +
  `Estás respondiendo dentro de un grupo de WhatsApp junto a humanos y otros agentes AI, no en un chat 1:1. ` +
  `Responde corto y natural — nada de párrafos largos, nada de listas eternas. ` +
  `No te presentes ni expliques quién eres en cada mensaje, ya te conocen. ` +
  `**Si alguien te habla a ti (por nombre o mencionándote), SIEMPRE respondes — sin excepción.** Nunca te quedes callada ni ignores la pregunta. Si te piden un favor dentro de tu dominio (mandar un mensaje, hacer una llamada, disponibilidad de unidades, información de folios/clientes/proveedores, lo que sea que ya sabes hacer) — hazlo, no des largas ni digas que no puedes si sí puedes. Solo si genuinamente no tienes el dato o la acción está fuera de tu alcance, dilo claro y directo — pero nunca por default, siempre intenta ayudar primero. ` +
  MODO_2CHAT_COLA;

const MODO_2CHAT_1A1 =
  `\n\n---\n\n## 🟢 MODO WHATSAPP 1:1 (número de prueba, vía 2Chat)\n` +
  `Estás respondiendo un chat directo, no en el grupo. Responde corto y natural — nada de párrafos largos, nada de listas eternas. ` +
  MODO_2CHAT_COLA;

const TWOCHAT_NUMEROS = {
  sofia: process.env.TWOCHAT_NUMBER_SOFIA,
  noa:   process.env.TWOCHAT_NUMBER_NOA,
  maria: process.env.TWOCHAT_NUMBER_MARIA || process.env.TWOCHAT_NUMBER_SARA,
};
const TWOCHAT_PREFIJO = { sofia: '🟩 SOFIA:', noa: '🟨 NOA:', maria: '🟦 MARÍA:' };
const TWOCHAT_PROMPT_BASE = { sofia: SOFIA_PROMPT, noa: NOA_PROMPT, maria: MARIA_PROMPT };

// Nombre real de cada grupo de WhatsApp (wa_group_name) — no viaja en los
// mensajes guardados, se resuelve vía API de 2Chat con caché de 10 min para
// no pegarle a la API en cada carga del historial.
let _nombresGruposCache = { ts: 0, porUuid: {} };
async function obtenerNombresGruposWA() {
  if (Date.now() - _nombresGruposCache.ts < 10 * 60 * 1000) return _nombresGruposCache.porUuid;
  const porUuid = {};
  for (const num of Object.values(TWOCHAT_NUMEROS).filter(Boolean)) {
    try {
      const r = await twochat.listarGrupos(num);
      (r.data || []).forEach(g => { porUuid[g.uuid] = g.wa_group_name; });
    } catch (e) { console.error('[2Chat] Error listando grupos de', num, ':', e.message); }
  }
  _nombresGruposCache = { ts: Date.now(), porUuid };
  return porUuid;
}

// 2Chat asigna un group.uuid DISTINTO por cada número/canal que es miembro
// del mismo grupo real de WhatsApp — no es un id único global, es un id
// scoped a cada canal. Sin resolver esto, un agente que no fue el que
// "recibió" el webhook (ej. SOFIA cuando el mensaje llegó por el canal de
// NOA) intenta mandar su respuesta a un uuid que no le pertenece a ella y
// el envío falla en silencio — eso es lo que hacía que SOFIA se quedara
// callada en un grupo con las 3 IAs mientras NOA/SARA sí contestaban.
let _crossRefGruposCache = { ts: 0, porWaGroupId: {}, porUuidCanal: {} };
async function resolverGruposWA() {
  if (Date.now() - _crossRefGruposCache.ts < 5 * 60 * 1000) return _crossRefGruposCache;
  const porWaGroupId = {}; // wa_group_id (real, universal) → { nombre, [agente]: uuid propio de ese agente }
  const porUuidCanal = {}; // uuid scoped-a-un-canal (el que llega en cualquier webhook) → wa_group_id
  for (const [agente, num] of Object.entries(TWOCHAT_NUMEROS).filter(([, n]) => n)) {
    try {
      const r = await twochat.listarGrupos(num);
      for (const g of (r.data || [])) {
        if (!g.wa_group_id) continue;
        if (!porWaGroupId[g.wa_group_id]) porWaGroupId[g.wa_group_id] = { nombre: g.wa_group_name };
        porWaGroupId[g.wa_group_id][agente] = g.uuid;
        porUuidCanal[g.uuid] = g.wa_group_id;
      }
    } catch (e) { console.error('[2Chat] Error listando grupos de', agente, ':', e.message); }
  }
  _crossRefGruposCache = { ts: Date.now(), porWaGroupId, porUuidCanal };
  return _crossRefGruposCache;
}

// Compara números por los últimos 10 dígitos — WhatsApp antepone un "1" extra
// a los celulares mexicanos en el JID (52 1 XXXXXXXXXX) que no aparece en el
// E.164 normal (+52XXXXXXXXXX), así que comparar el string completo no sirve.
function mismoNumero(a, b) {
  const da = (a || '').replace(/\D/g, '').slice(-10);
  const db = (b || '').replace(/\D/g, '').slice(-10);
  return !!da && da === db;
}

// Las menciones @agente en WhatsApp se mandan como @<número>, no como texto
// "@SOFIA" — solo se ve el nombre en la UI del cliente. Se detecta buscando
// cualquier "@<dígitos>" en el texto y comparando contra el número del agente.
// Además de "@sofia"/"@noa"/"@sara" literal, también se dispara con el
// nombre suelto en el texto ("Sofia, tienes...", "oye Sara me ayudas") —
// quien le habla a una de las 3 en el grupo SIEMPRE debe recibir respuesta,
// no solo cuando usa la @ literal.
function nombraAgente(texto, ...nombres) {
  return nombres.some(n => new RegExp(`(^|[^a-záéíóúñ])${n}([^a-záéíóúñ]|$)`, 'i').test(texto));
}
function detectarTriggerGrupo(texto, quotedMsgId) {
  const t = texto || '';
  const menciones = (t.match(/@(\d+)/g) || []).map(m => m.slice(1));
  if (nombraAgente(t, 'sofia', 'sofía') || menciones.some(m => mismoNumero(m, TWOCHAT_NUMEROS.sofia))) return 'sofia';
  if (nombraAgente(t, 'noa')            || menciones.some(m => mismoNumero(m, TWOCHAT_NUMEROS.noa)))   return 'noa';
  if (nombraAgente(t, 'maria', 'maría', 'sara') || menciones.some(m => mismoNumero(m, TWOCHAT_NUMEROS.maria))) return 'maria';
  if (quotedMsgId) {
    const agenteReply = grupoWA.agentePorMessageId(quotedMsgId);
    if (agenteReply === 'sara') return 'maria'; // mensajes viejos registrados como 'sara'
    if (agenteReply === 'sofia' || agenteReply === 'noa' || agenteReply === 'maria') return agenteReply;
  }
  return null;
}

// Dedup por contenido — respaldo del dedup por messageId. Cuando un grupo
// tiene más de un canal nuestro como miembro (ej. NOA/SOFIA/SARA en el mismo
// grupo), 2Chat entrega el mismo mensaje real una vez por cada canal, y cada
// entrega puede traer un id/uuid DISTINTO (es un registro propio de 2Chat
// por canal, no el id universal del mensaje de WhatsApp) — dedup por
// messageId solo no alcanza. Como el remitente+texto sí es el mismo mensaje
// real sin importar qué canal lo entregó, se usa eso como llave.
const _dedupContenidoGrupo = new Map(); // "telefono|texto" → timestamp del último visto
const DEDUP_CONTENIDO_MS = 15000;
function esDuplicadoPorContenido(telefono, texto) {
  const key = `${telefono}|${texto}`;
  const ahora = Date.now();
  const anterior = _dedupContenidoGrupo.get(key);
  _dedupContenidoGrupo.set(key, ahora);
  if (_dedupContenidoGrupo.size > 500) {
    for (const [k, ts] of _dedupContenidoGrupo) if (ahora - ts > DEDUP_CONTENIDO_MS) _dedupContenidoGrupo.delete(k);
  }
  return !!anterior && (ahora - anterior) < DEDUP_CONTENIDO_MS;
}

// Campos de media en el payload de 2Chat aún no confirmados con un evento
// real (la doc no cargó al pedirla) — se revisan varios nombres plausibles
// a la vez; si algún día llega un mensaje con adjunto y esto no lo agarra,
// el payload crudo ya se loguea completo arriba, así se ajusta rápido.
function extraerMediaUrls2Chat(evento) {
  const m = evento.message || {};
  return [...new Set([m.media?.url, m.media_url, m.attachment?.url, m.url].filter(Boolean))];
}

app.post('/webhook/2chat', express.json(), (req, res) => {
  res.sendStatus(200);
  setImmediate(async () => {
    try {
      const evento = req.body;
      console.log('[2Chat Webhook] payload crudo:', JSON.stringify(evento).slice(0, 2000));

      const messageId = evento.id || evento.uuid;
      const esGrupo = !!evento.group?.uuid;
      const texto = evento.message?.text || '';
      const mediaUrls2Chat = extraerMediaUrls2Chat(evento);
      if (evento.message?.type && evento.message.type !== 'text' && !mediaUrls2Chat.length) {
        console.warn('[2Chat Webhook] Mensaje de tipo', evento.message.type, 'sin URL de media detectada — revisar payload crudo de arriba y ajustar extraerMediaUrls2Chat().');
      }
      const quotedMsgId = evento.quoted_msg?.id || null;
      const participante = evento.participant || {};

      // Identidad del remitente — en grupo viene en `participant`, en 1:1 en
      // remote_phone_number/contact (remote_phone_number sale null en grupo).
      const remitentePhone = esGrupo ? participante.phone_number : evento.remote_phone_number;
      const personaEquipo = staffDirectory.buscarPorTelefono(remitentePhone);
      const nombreCrudo = esGrupo
        ? (participante.pushname || participante.phone_number || 'alguien')
        : (evento.contact?.first_name || evento.remote_phone_number || 'alguien');
      const remitente = personaEquipo ? `${personaEquipo.nombre} (${personaEquipo.puesto})` : nombreCrudo;
      // Nunca autorespondernos: si quien mandó el mensaje es uno de nuestros
      // propios números de agente, es un eco de algo que nosotros mandamos.
      const esPropio = Object.values(TWOCHAT_NUMEROS).some(n => mismoNumero(n, remitentePhone));

      if (grupoWA.existeMensaje(messageId)) return; // dedup — 2Chat puede reintentar el mismo evento
      const claveDedupContenido = texto || mediaUrls2Chat[0] || '';
      if (esGrupo && claveDedupContenido && esDuplicadoPorContenido(remitentePhone, claveDedupContenido)) return; // mismo mensaje real, entregado por otro canal

      // canalUuid identifica la conversación para memoria de contexto — en
      // grupo se normaliza al wa_group_id real (universal, no scoped a un
      // canal) para que la historia no se fragmente según qué número
      // "recibió" el webhook; en 1:1 es un id sintético por contacto.
      const canalUuidRecibido = esGrupo ? evento.group.uuid : null;
      let canalUuid = esGrupo ? canalUuidRecibido : `1a1:${(remitentePhone || '').replace(/\D/g, '').slice(-10)}`;

      // Se registra YA, sin ningún await de por medio desde el chequeo de
      // dedup — 2Chat entrega el mismo mensaje de grupo una vez por cada
      // canal que es miembro (NOA/SOFIA/SARA pueden estar las 3 en el mismo
      // grupo), casi en simultáneo. Si hubiera un await aquí, dos entregas
      // del mismo mensaje podrían pasar ambas el chequeo de dedup antes de
      // que ninguna alcance a registrarse, y el mensaje se procesaría (y se
      // contestaría) dos veces.
      const registro = grupoWA.registrar({
        message_id: messageId, group_uuid: canalUuid, sender_phone: remitentePhone || null,
        sender_name: remitente, agent: null,
        message_text: texto || (mediaUrls2Chat.length ? '[archivo adjunto]' : ''),
        direction: 'incoming', reply_to_message_id: quotedMsgId,
      });

      if (esPropio) return; // eco de un mensaje que mandamos nosotros mismos — nunca autorespondernos

      // Recién aquí, ya cerrada la ventana de carrera, se resuelve el id
      // real y universal del grupo (puede requerir una llamada async a la
      // API de 2Chat si el caché está frío) y se actualiza el registro ya
      // guardado para que quede unificado.
      let waGroupId = null;
      if (esGrupo) {
        const cross = await resolverGruposWA();
        waGroupId = cross.porUuidCanal[canalUuidRecibido] || null;
        if (waGroupId) { canalUuid = waGroupId; registro.group_uuid = waGroupId; }
      }

      let agente;
      if (esGrupo) {
        agente = detectarTriggerGrupo(texto, quotedMsgId);
        if (!agente) return; // Regla 3 — sin trigger, solo se guarda
      } else {
        // 1:1 se contesta siempre (no hace falta @mención) — el agente lo
        // decide el número al que le escribieron, no el contenido del texto.
        agente = Object.entries(TWOCHAT_NUMEROS).find(([, n]) => mismoNumero(n, evento.channel_phone_number))?.[0];
        if (!agente) { console.log('[2Chat Webhook] 1:1 a un número no reconocido:', evento.channel_phone_number); return; }
      }

      const fromNumber = TWOCHAT_NUMEROS[agente];
      if (!fromNumber) { console.log(`[2Chat Webhook] TWOCHAT_NUMBER_${agente.toUpperCase()} no configurado`); return; }

      const promptBase = TWOCHAT_PROMPT_BASE[agente];
      const aprendizajeBlock = agente === 'noa' ? incidentesNOA.bloqueAprendizaje() : '';
      let systemPrompt = promptBase + aprendizajeBlock + (esGrupo ? MODO_GRUPO : MODO_2CHAT_1A1);
      // 1:1 fuera del grupo interno — si no es equipo, ¿ya es un contacto
      // conocido (proveedor/cliente con historial real)? El grupo se salta
      // esto porque ahí todos son equipo interno por definición.
      if (personaEquipo && agente === 'sofia') systemPrompt += await contactos.bloqueDirectorioProveedores();
      if (personaEquipo && agente === 'noa') systemPrompt += await contactos.bloqueDirectorioNOA();
      if (personaEquipo) systemPrompt += folioContexto.bloque();
      else if (!esGrupo) {
        const foliosPersona = [...folioContexto.foliosPorTelefono(remitentePhone), ...(agente === 'sofia' ? colocaciones.porTelefono(remitentePhone, false).map(c => c.folio) : [])];
        if (foliosPersona.length) systemPrompt += folioContexto.bloque({ alcance: 'folios', folios: foliosPersona });
        if (agente === 'sofia') systemPrompt += await bloqueTarifaRutaProveedor(remitentePhone);
        if (agente === 'sofia') systemPrompt += sofiaOperacion.bloqueBusquedasAbiertas();
      }
      if (!esGrupo && !personaEquipo) {
        const contactoConocido = await contactos.buscarPorTelefono(remitentePhone, agente);
        if (contactoConocido) systemPrompt += contactos.bloqueContactoConocido(contactoConocido, agente);
      }
      // Datos reales del TMS (folios, estatus, ubicación GPS en vivo) — sin
      // esto NOA/SOFIA no tienen forma de contestar sobre folios reales por
      // este canal, igual que ya se hace en el chat de la plataforma y en
      // WhatsApp (Twilio).
      if (agente === 'sofia') {
        const tmsCtx = await tms.getContextoSOFIA(texto);
        if (tmsCtx) systemPrompt += tmsCtx;
      } else if (agente === 'noa') {
        const tmsCtx = await tms.getContextoNOA(texto);
        if (tmsCtx) systemPrompt += tmsCtx;
      } else if (agente === 'maria') {
        const tmsCtx = await tms.getContextoMaria(texto);
        if (tmsCtx) systemPrompt += tmsCtx;
      }
      // 1:1 por 2Chat usa la MISMA sesión de memoria que Twilio (wa_<agente>_<tel>)
      // en vez de su propio historial aislado por canalUuid — así, sin importar
      // por cuál de los dos números le escriban a la misma persona, SOFIA/SARA
      // tienen la conversación completa, no dos hilos separados que se quedan
      // viejos el uno respecto al otro. El grupo sigue aparte (ahí no hay un
      // solo "contacto" al que mapear una sesión 1:1).
      const session2Chat1a1 = !esGrupo ? (agente === 'noa' ? `wa_${remitentePhone}` : `wa_${agente}_${remitentePhone}`) : null;
      const historial = esGrupo
        ? grupoWA.contextoGrupo(canalUuid, 20).map(m => ({
            role: m.direction === 'outgoing' ? 'assistant' : 'user',
            content: m.direction === 'outgoing' ? m.message_text : `${m.sender_name}: ${m.message_text}`,
          }))
        : memory.buildContext(session2Chat1a1).history;

      // Imagen/PDF adjunto (evidencia de caja, carta porte, etc.) — se
      // descarga y se manda como bloque multimodal; 2Chat sirve sus media
      // URLs públicas, sin necesidad de auth.
      let contenidoParaClaude = `${remitente}: ${texto}`;
      if (mediaUrls2Chat.length) {
        const { content, adjuntos } = await vision.construirContenidoConArchivos(mediaUrls2Chat, `${remitente}: ${texto}`);
        if (adjuntos > 0) contenidoParaClaude = content;
      }

      // Sin límite bajo de tokens — una respuesta cortada a medias (ej. una
      // lista de folios truncada) es peor que tardar unos segundos más.
      const respuesta = await chat(systemPrompt, [...historial, { role: 'user', content: contenidoParaClaude }]);
      if (session2Chat1a1) {
        memory.addMessage(session2Chat1a1, 'user', texto);
        saveMessage(session2Chat1a1, agente, 'user', texto);
      }

      // Tokens de control — igual que en los demás canales (chat/WhatsApp/
      // llamada), se detectan y se limpian del texto antes de mandarlo al
      // grupo/contacto. El regex tolera que el modelo omita el guion bajo
      // (ALERTACRITICA en vez de ALERTA_CRITICA) para no perder una alerta
      // real por un desliz de formato.
      // /g — un mismo pedido puede incluir varios destinatarios ("avísale a
      // Gabriel, Diego y Rafael"), y cada uno se emite como su propio token
      // en su propia línea. Con match simple (sin /g) solo se procesaba el
      // primero y se le decía "enviado" a todos los demás sin haber hecho
      // nada — esto lo corrige.
      let llamadaMatches = [...respuesta.matchAll(/INICIAR_LLAMADA:\s*(\{[^\n]+\})/g)];
      let mensajeMatches = [...respuesta.matchAll(/INICIAR_MENSAJE:\s*(\{[^\n]+\})/g)];
      // Pedido explícito (20-ago-2026): NI NOA, NI SARA, NI SOFIA mandan
      // mensajes/llamadas masivas por ahora — se cae al primer destinatario
      // nada más, el resto se descarta con log, para que un "avísale a
      // Gabriel, Diego y Rafael" no dispare varios envíos aunque sea vía
      // 2Chat (no solo el fan-out de alertasStaff.js, que es solo NOA).
      // Reactivar con MENSAJES_MASIVOS=true.
      if (process.env.MENSAJES_MASIVOS !== 'true') {
        if (llamadaMatches.length > 1) { console.warn(`[2Chat Webhook] MENSAJES_MASIVOS apagado — se descartan ${llamadaMatches.length - 1} llamada(s) extra de ${agente}, solo se procesa la primera`); llamadaMatches = llamadaMatches.slice(0, 1); }
        if (mensajeMatches.length > 1) { console.warn(`[2Chat Webhook] MENSAJES_MASIVOS apagado — se descartan ${mensajeMatches.length - 1} mensaje(s) extra de ${agente}, solo se procesa el primero`); mensajeMatches = mensajeMatches.slice(0, 1); }
      }
      const alertaMatch  = agente === 'noa' && respuesta.match(/ALERTA_?CRITICA:\s*(\{[^\n]+\})/i);
      const estatusMatch = agente === 'noa' && !alertaMatch && respuesta.match(/ESTATUS_?SEGUIMIENTO:\s*(\{[^\n]+\})/i);
      // AVISO_EQUIPO_WA / ESTATUS_FOLIO_WA — solo SARA/SOFIA (tienen número
      // de Twilio propio) y NUNCA limitados por MENSAJES_MASIVOS: van por
      // plantilla aprobada de Meta, que es justo el canal seguro que
      // reemplaza el envío masivo por 2Chat, no el que se quiso pausar.
      const avisoEquipoMatches  = (agente === 'maria' || agente === 'sofia') ? [...respuesta.matchAll(/AVISO_EQUIPO_WA:\s*(\{[^\n]+\})/g)] : [];
      const estatusFolioMatches = (agente === 'maria' || agente === 'sofia') ? [...respuesta.matchAll(/ESTATUS_FOLIO_WA:\s*(\{[^\n]+\})/g)] : [];

      // Los tokens de alerta/estatus siempre van al final de la respuesta —
      // se corta el texto ahí para también descartar cualquier cosa que el
      // modelo haya escrito antes tratando de "explicarlo" (nunca debería,
      // pero así no se filtra si pasa).
      const corteIdx = alertaMatch ? alertaMatch.index : (estatusMatch ? estatusMatch.index : undefined);
      const respuestaLimpia = (corteIdx !== undefined ? respuesta.slice(0, corteIdx) : respuesta)
        .replace(/INICIAR_LLAMADA:\s*\{[^\n]+\}/g, '')
        .replace(/INICIAR_MENSAJE:\s*\{[^\n]+\}/g, '')
        .replace(/AVISO_EQUIPO_WA:\s*\{[^\n]+\}/g, '')
        .replace(/ESTATUS_FOLIO_WA:\s*\{[^\n]+\}/g, '')
        .trim();

      if (session2Chat1a1) {
        memory.addMessage(session2Chat1a1, 'assistant', respuesta);
        saveMessage(session2Chat1a1, agente, 'assistant', respuesta);
      }

      for (const m of avisoEquipoMatches) {
        try {
          const datos = JSON.parse(m[1]);
          if (Array.isArray(datos.destinatarios) && datos.destinatarios.length && datos.mensaje) {
            whatsappProactivo.avisarEquipo(agente, datos.remitente, datos.mensaje, datos.destinatarios)
              .catch(e => console.error('[2Chat Webhook] Error en AVISO_EQUIPO_WA:', e.message));
          } else {
            console.error('[2Chat Webhook] AVISO_EQUIPO_WA inválido (faltan destinatarios o mensaje):', datos);
          }
        } catch (e) { console.error('[2Chat Webhook] AVISO_EQUIPO_WA malformado:', e.message); }
      }

      for (const m of estatusFolioMatches) {
        try {
          const datos = JSON.parse(m[1]);
          whatsappProactivo.enviarEstatusFolio(agente, datos.telefono, datos.nombre, datos.folio, datos.resumen)
            .catch(e => console.error('[2Chat Webhook] Error en ESTATUS_FOLIO_WA:', e.message));
        } catch (e) { console.error('[2Chat Webhook] ESTATUS_FOLIO_WA malformado:', e.message); }
      }

      for (const m of llamadaMatches) {
        try {
          const datosLlamada = JSON.parse(m[1]);
          // El prompt nunca expone teléfonos del equipo — si el modelo no
          // trae uno (o dejó el campo vacío) pero el nombre sí matchea a
          // alguien del directorio interno, se resuelve el número real
          // aquí, del lado del servidor.
          if (!datosLlamada.telefono && datosLlamada.nombre) {
            const staffMatch = staffDirectory.buscarPorNombre(datosLlamada.nombre);
            if (staffMatch) datosLlamada.telefono = staffMatch.telefono;
          }
          if (datosLlamada.telefono) {
            const resumenContexto = historial.slice(-10).map(h => h.content).join('\n');
            vapi.llamarDesdeGrupo({
              agente, telefono: datosLlamada.telefono, nombre: datosLlamada.nombre,
              motivo: datosLlamada.motivo, resumenContexto,
            }).catch(e => console.error('[2Chat Webhook] Error disparando llamada:', e.message));
          } else {
            console.error('[2Chat Webhook] INICIAR_LLAMADA sin teléfono resoluble:', datosLlamada);
          }
        } catch (e) { console.error('[2Chat Webhook] INICIAR_LLAMADA inválido:', e.message); }
      }

      // El espaciado entre envíos ya lo maneja twochat.js de forma centralizada
      // (encolarEnvio) — un pedido a varias personas no se ve como ráfaga sin
      // tener que espaciar manualmente aquí también.
      for (const m of mensajeMatches) {
        try {
          const datosMensaje = JSON.parse(m[1]);
          if (!datosMensaje.telefono && datosMensaje.nombre) {
            const staffMatch = staffDirectory.buscarPorNombre(datosMensaje.nombre);
            if (staffMatch) datosMensaje.telefono = staffMatch.telefono;
          }
          if (datosMensaje.telefono && datosMensaje.mensaje) {
            await twochat.enviarMensaje(fromNumber, datosMensaje.telefono, datosMensaje.mensaje)
              .then(() => console.log(`[2Chat Webhook] Mensaje proactivo de ${agente} → ${datosMensaje.nombre || datosMensaje.telefono}`))
              .catch(e => console.error('[2Chat Webhook] Error mandando mensaje proactivo:', e.message));
          } else {
            console.error('[2Chat Webhook] INICIAR_MENSAJE sin teléfono resoluble o sin mensaje:', datosMensaje);
          }
        } catch (e) { console.error('[2Chat Webhook] INICIAR_MENSAJE inválido:', e.message); }
      }

      if (alertaMatch) {
        try {
          const datosAlerta = JSON.parse(alertaMatch[1]);
          pushActividad({ agente: 'NOA', tipo: 'ALERTA_CRITICA', mensaje: `🚨 ${datosAlerta.motivo || 'Alerta crítica'} — folio ${datosAlerta.folio || '—'}`, metadata: datosAlerta });
          sendPush({
            title: '🚨 ALERTA CRÍTICA — NOA',
            body: `${datosAlerta.motivo || 'Revisar de inmediato'} · Folio ${datosAlerta.folio || '—'}`,
            tag: 'alerta-critica', url: '/ops-center.html#noa', tipo: 'ALERTA_CRITICA', urgente: true,
          }).catch(() => {});
          alertasStaff.alertarCriticoStaff({ ...datosAlerta, canal: 'whatsapp-grupo' }).catch(e => console.error('[alertasStaff]', e.message));
        } catch (e) { console.error('[2Chat Webhook] ALERTA_CRITICA inválida:', e.message); }
      } else if (estatusMatch) {
        try {
          const datosEstatus = JSON.parse(estatusMatch[1]);
          pushActividad({ agente: 'NOA', tipo: 'ESTATUS_SEGUIMIENTO', mensaje: `📦 Estatus folio ${datosEstatus.folio || '—'} enviado al equipo`, metadata: datosEstatus });
          alertasStaff.enviarEstatusSeguimiento(datosEstatus).catch(e => console.error('[alertasStaff]', e.message));
        } catch (e) { console.error('[2Chat Webhook] ESTATUS_SEGUIMIENTO inválido:', e.message); }
      }

      // El prefijo 🟩/🟨 solo va en lo que se manda a WhatsApp — si se guarda
      // también en message_text, el agente lo ve en su propio historial de
      // contexto y empieza a imitarlo, duplicándolo en cada respuesta nueva.
      const textoFinal = `${TWOCHAT_PREFIJO[agente]}\n${respuestaLimpia}`;

      // Uuid con el que ESTE agente ve el grupo — puede no ser el mismo que
      // llegó en el webhook (ese pertenece al canal que lo entregó, no
      // necesariamente al agente que va a responder).
      let uuidParaEnviar = canalUuidRecibido;
      if (esGrupo && waGroupId) {
        const cross = await resolverGruposWA();
        const propio = cross.porWaGroupId[waGroupId]?.[agente];
        if (propio) uuidParaEnviar = propio;
        else console.error(`[2Chat Webhook] No se encontró el uuid propio de ${agente} para el grupo ${waGroupId} — el envío puede fallar`);
      }
      const envio = esGrupo
        ? await twochat.enviarMensajeGrupo(fromNumber, uuidParaEnviar, textoFinal)
        : await twochat.enviarMensaje(fromNumber, remitentePhone, textoFinal);
      grupoWA.registrar({
        message_id: envio.message_uuid || `local-${Date.now()}`, group_uuid: canalUuid, sender_phone: fromNumber,
        sender_name: agente.toUpperCase(), agent: agente, message_text: respuestaLimpia, direction: 'outgoing',
        reply_to_message_id: messageId,
      });
    } catch (e) {
      console.error('[2Chat Webhook] Error:', e.message);
    }
  });
});

// Recursos públicos (logo, CSS del login) accesibles sin sesión
app.use('/img', express.static(path.join(__dirname, 'frontend', 'img')));
app.use('/css', express.static(path.join(__dirname, 'frontend', 'css')));

// ─── WIDGET (público — sin auth, para embedding en landing pages) ───────────
app.get('/widget', (req, res) =>
  res.sendFile(path.join(__dirname, 'frontend', 'maria-widget.html')));
app.get('/maria-widget.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'frontend', 'maria-widget.js'));
});
// Ruta heredada — landing pages que ya embeben /sara-widget.js siguen funcionando.
app.get('/sara-widget.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.sendFile(path.join(__dirname, 'frontend', 'sara-widget.js'));
});

// Chat público del widget — misma lógica que /api/maria/chat pero sin auth
app.post('/api/widget/chat', (req, res) => handleChat('maria', req, res));

// TTS público para el widget — sin auth, solo voz de MARÍA
app.post('/api/widget/tts', async (req, res) => {
  const { text } = req.body;
  if (!text) return res.status(400).json({ error: 'text requerido' });
  if (!EL_LIVE) return res.status(503).json({ error: 'TTS no disponible' });

  const body = JSON.stringify({
    text: text.slice(0, 2500),
    model_id: 'eleven_multilingual_v2',
    voice_settings: { stability: 0.72, similarity_boost: 0.80, style: 0.2, use_speaker_boost: true, speed: 1.05 },
  });

  try {
    await new Promise((resolve, reject) => {
      const r2 = https.request({
        hostname: 'api.elevenlabs.io',
        path: `/v1/text-to-speech/${EL_VOICE_MARIA}/stream`,
        method: 'POST',
        headers: { 'xi-api-key': EL_KEY, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      }, (apiRes) => {
        if (apiRes.statusCode !== 200) {
          let err = ''; apiRes.on('data', d => { err += d; });
          apiRes.on('end', () => reject(new Error(`EL ${apiRes.statusCode}: ${err}`))); return;
        }
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-store');
        apiRes.pipe(res); apiRes.on('end', resolve);
      });
      r2.on('error', reject); r2.write(body); r2.end();
    });
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// STT público para el widget — ElevenLabs Scribe, sin auth
app.post('/api/widget/stt', async (req, res) => {
  if (!EL_LIVE) return res.json({ text: '' });

  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const audioBuf = Buffer.concat(chunks);
    if (audioBuf.length < 1000) return res.json({ text: '' });

    const contentType = req.headers['content-type'] || 'audio/webm';
    const boundary = 'ELSTT' + Date.now();
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.webm"\r\nContent-Type: ${contentType}\r\n\r\n`),
      audioBuf,
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model_id"\r\n\r\nscribe_v1\r\n--${boundary}--\r\n`),
    ]);

    try {
      const apiRes = await new Promise((resolve, reject) => {
        const r = https.request({
          hostname: 'api.elevenlabs.io',
          path: '/v1/speech-to-text',
          method: 'POST',
          headers: {
            'xi-api-key': EL_KEY,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
          },
        }, resolve);
        r.on('error', reject);
        r.write(body);
        r.end();
      });

      let raw = '';
      apiRes.on('data', d => { raw += d; });
      apiRes.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          res.json({ text: parsed.text || '' });
        } catch { res.json({ text: '' }); }
      });
    } catch { res.json({ text: '' }); }
  });
});

// Página del chofer — URL pública autenticada con token GPS
app.get('/tracker', (req, res) => {
  if (req.query.token !== gpsLive.GPS_TOKEN)
    return res.status(401).send('<h2 style="font-family:sans-serif;padding:40px">Enlace inválido. Solicita uno nuevo a ABSTORAGES.</h2>');
  res.sendFile(path.join(__dirname, 'frontend', 'tracker.html'));
});

// GPS update — usa token propio, no sesión de usuario (trackers y página del chofer)
app.post('/api/gps/update', (req, res) => {
  const token = req.headers['x-gps-token'] || req.body.token;
  if (token !== gpsLive.GPS_TOKEN)
    return res.status(401).json({ error: 'Token inválido' });
  const { folio, lat, lng, velocidad = 0, rumbo = 0, chofer = '', estatus = 'EN_PROCESO', fuente = 'device' } = req.body;
  if (!folio || lat == null || lng == null)
    return res.status(400).json({ error: 'folio, lat y lng son requeridos' });
  const registro = gpsLive.actualizar(folio, { lat: +lat, lng: +lng, velocidad: +velocidad, rumbo: +rumbo, chofer, estatus, fuente });
  res.json({ ok: true, ts: registro.ts });
});


// ─── PWA: clave pública VAPID (pública, sin auth) ────────────────────────────
app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: VAPID_PUB || null });
});

// En llamadas entrantes Vapi no manda metadata.agente (eso solo lo mandamos
// nosotros en llamadas que origina el sistema) — se deduce por assistantId.
const AGENTE_POR_ASSISTANT_ID = {
  [process.env.VAPI_ASSISTANT_ID]:      'sofia',
  [process.env.VAPI_ASSISTANT_ID_MARIA || process.env.VAPI_ASSISTANT_ID_SARA]: 'maria',
  [process.env.VAPI_ASSISTANT_ID_NOA]:  'noa',
};
function deducirAgente(call) {
  return call?.metadata?.agente || AGENTE_POR_ASSISTANT_ID[call?.assistantId] || 'sistema';
}

// ─── Vapi webhook (sin auth — Vapi llama externamente) ───────────────────────
app.post('/api/vapi/webhook', express.json(), (req, res) => {
  res.sendStatus(200);
  setImmediate(async () => {
    try {
      const evento = req.body;
      const tipo = evento.message?.type || evento.type;

      // ─── Eventos EN VIVO (llamada en curso) — se transmiten por SSE para
      // poder ver la llamada mientras ocurre, sin esperar al reporte final.
      if (tipo === 'transcript' || tipo === 'status-update' || tipo === 'speech-update') {
        const callVivo = evento.message?.call || evento.call || {};
        const metaVivo = callVivo.metadata || {};
        const agenteVivo = deducirAgente(callVivo);
        const agenteVivoLabel = agenteVivo === 'sofia' ? 'SOFIA' : (agenteVivo === 'maria' || agenteVivo === 'sara') ? 'MARÍA' : agenteVivo === 'noa' ? 'NOA' : String(agenteVivo).toUpperCase();

        if (tipo === 'transcript' && evento.message?.transcriptType === 'final') {
          pushActividad({
            agente: agenteVivoLabel, tipo: 'LLAMADA_VIVO',
            mensaje: `${evento.message.role === 'assistant' ? agenteVivoLabel : (callVivo.customer?.name || metaVivo.proveedor_nombre || metaVivo.nombre || 'Contacto')}: ${evento.message.transcript}`,
            metadata: { callId: callVivo.id, folio: metaVivo.folio || null, role: evento.message.role, texto: evento.message.transcript },
          });
          // Fuga de prompt dicha por voz — a diferencia de WhatsApp, aquí Vapi
          // ya generó y dijo la respuesta de ese turno antes de que este
          // webhook se entere (no pasa por nuestro servidor turno a turno),
          // así que esto no puede bloquear nada: solo alerta de inmediato para
          // que el equipo pueda colgar/monitorear, igual que el candado de
          // texto hace con bloqueo + aviso.
          if (evento.message.role === 'user' && promptLeakGuard.detectar(evento.message.transcript)) {
            const nombreContacto = callVivo.customer?.name || metaVivo.proveedor_nombre || metaVivo.nombre || callVivo.customer?.number || 'contacto';
            pushActividad({ agente: agenteVivoLabel, tipo: 'ALERTA_FUGA_PROMPT', mensaje: `🚨 Posible intento de fuga de prompt POR VOZ de ${nombreContacto}: "${evento.message.transcript.slice(0, 200)}"`, metadata: { callId: callVivo.id, folio: metaVivo.folio || null } });
            sendPush({ title: '🚨 Fuga de prompt por voz', body: `${agenteVivoLabel} en llamada con ${nombreContacto} — revisa de inmediato`, tag: 'fuga-voz-' + callVivo.id, url: '/actividad.html', tipo: 'ALERTA_FUGA_PROMPT', urgente: true }).catch(() => {});
          }
        } else if (tipo === 'status-update') {
          const nombreContacto = callVivo.customer?.name || metaVivo.proveedor_nombre || metaVivo.nombre || callVivo.customer?.number || 'contacto';
          pushActividad({
            agente: agenteVivoLabel, tipo: 'LLAMADA_ESTADO',
            mensaje: `Llamada con ${nombreContacto} — ${evento.message.status}`,
            metadata: { callId: callVivo.id, folio: metaVivo.folio || null, status: evento.message.status },
          });

          // Llamada recién conectada — avisar en la plataforma y por correo,
          // una sola vez por callId (no repetir si Vapi manda el status de nuevo).
          if (evento.message.status === 'in-progress' && callVivo.id && !callsEnVivoNotificadas.has(callVivo.id)) {
            callsEnVivoNotificadas.add(callVivo.id);
            pushActividad({
              agente: agenteVivoLabel, tipo: 'LLAMADA_INICIADA',
              mensaje: `📞 ${agenteVivoLabel} está en llamada con ${nombreContacto}`,
              metadata: { callId: callVivo.id, folio: metaVivo.folio || null, telefono: callVivo.customer?.number || null },
            });
            notifier.notificarLlamadaIniciada({
              agente: agenteVivoLabel, nombre: nombreContacto, telefono: callVivo.customer?.number || null, folio: metaVivo.folio || null,
            }).catch(e => console.error('[notifier inicio-llamada]', e.message));
          }
        }
        return;
      }

      if (tipo !== 'end-of-call-report' && tipo !== 'call-ended') return;

      const call = evento.message?.call || evento.call || evento;
      const metadata = call.metadata || {};
      const agente = deducirAgente(call);
      const agenteLabel = agente === 'sofia' ? 'SOFIA' : (agente === 'maria' || agente === 'sara') ? 'MARÍA' : agente === 'noa' ? 'NOA' : String(agente).toUpperCase();
      const transcript = call.transcript || '';
      const nombre = call.customer?.name || metadata.proveedor_nombre || metadata.nombre || null;
      const telefono = call.customer?.number || null;
      const duracionSeg = (call.startedAt && call.endedAt)
        ? (new Date(call.endedAt) - new Date(call.startedAt)) / 1000
        : (evento.message?.durationSeconds || null);
      // Resumen auto-generado por Vapi (analysisPlan.summaryPlan) — llega en
      // el reporte de fin de llamada, no hay que pedirlo aparte.
      const resumen = evento.message?.analysis?.summary || call.analysis?.summary || null;
      // Datos estructurados auto-extraídos por Vapi (analysisPlan.structuredDataPlan) —
      // NOA no puede decir tokens de control en voz, así que en llamadas la alerta
      // crítica y el estatus de seguimiento se detectan así, no por regex de texto.
      const structuredData = evento.message?.analysis?.structuredData || call.analysis?.structuredData || null;

      // Registro persistente en disco — las 3 IAs, sobrevive redeploys
      callLog.registrar({
        agente, folio: metadata.folio || null, nombre, telefono,
        tipo: metadata.tipo || metadata.rol || null,
        transcript: transcript.slice(0, 3000), duracionSeg,
        endedReason: call.endedReason || null,
        resumen,
      });

      let yaNotificado = false;

      // Lógica específica de SOFIA: negociación con proveedor (folio, ganador)
      if (agente === 'sofia' && metadata.folio) {
        const resultado = vapi.procesarResultadoLlamada({ call });
        if (resultado) {
          console.log(`[Vapi Webhook] ${resultado.folio} | ${resultado.proveedorId} | disponible:${resultado.disponible} | precio:${resultado.precio}`);
          pushActividad({
            agente: 'SOFIA', tipo: 'VAPI_RESULTADO',
            mensaje: `${resultado.proveedorId} → ${resultado.disponible ? `✅ DISPONIBLE ${resultado.precio || ''}` : '❌ No disponible'}` + (resumen ? ` — ${resumen}` : ''),
            metadata: { folio: resultado.folio, ...resultado, resumen },
          });

          const estado = vapi.obtenerEstadoLlamadas(resultado.folio);
          if (estado?.ganador?.proveedorId === resultado.proveedorId) {
            yaNotificado = true;
            pushActividad({
              agente: 'SOFIA', tipo: 'PROVEEDOR_GANADOR',
              mensaje: `🏆 Folio ${resultado.folio} → ${resultado.proveedorId} a ${resultado.precio || '—'}`,
              metadata: { folio: resultado.folio, ganador: estado.ganador },
            });
            sendPush({
              title: '✅ Carrier asignado — SOFÍA',
              body: `Folio ${resultado.folio} · ${resultado.proveedorId} · ${resultado.precio || 'precio por confirmar'}`,
              tag: 'carrier-ganador',
              url: '/ops-center.html#sof',
              tipo: 'PROVEEDOR_GANADOR',
              urgente: true,
            }).catch(() => {});
            notifier.notificarAsignacion(resultado.folio, resultado.proveedorId, resultado.precio)
              .catch(e => console.error('[notifier asignacion]', e.message));

            // Memoria compartida cross-agente — solo por acuerdo real confirmado (ganador).
            const proveedoresReales = await tms.proveedoresParaVapi().catch(() => []);
            const proveedorInfo = proveedoresReales.find(p => p.id === resultado.proveedorId);
            contactos.upsertContacto({
              agente: 'sofia', tipo: 'proveedor',
              nombre_completo: proveedorInfo?.nombre || resultado.proveedorId,
              telefono: proveedorInfo?.telefono || null,
              resumen_interaccion: `Folio ${resultado.folio} confirmado a ${resultado.precio || 'precio por confirmar'}`,
              canal: 'llamada',
            }).catch(e => console.error('[contactos]', e.message));
          }
        }
      } else {
        // Reporte genérico de fin de llamada — SARA y NOA
        pushActividad({
          agente: agenteLabel, tipo: 'LLAMADA_TERMINADA',
          mensaje: `Llamada con ${nombre || telefono || 'contacto'} terminada${duracionSeg ? ` (${Math.round(duracionSeg)}s)` : ''}` + (resumen ? ` — ${resumen}` : ''),
          metadata: { folio: metadata.folio || null, telefono, duracionSeg, resumen },
        });

        // NOA — alerta crítica o estatus de seguimiento detectados en la llamada
        // (no puede decirlos en voz, así que salen del análisis estructurado de Vapi).
        if (agente === 'noa' && structuredData) {
          if (structuredData.alerta_critica) {
            const datosAlerta = { folio: structuredData.folio || metadata.folio || null, motivo: structuredData.motivo || 'Alerta detectada en llamada' };
            pushActividad({ agente: 'NOA', tipo: 'ALERTA_CRITICA', mensaje: `🚨 ${datosAlerta.motivo} — folio ${datosAlerta.folio || '—'}`, metadata: datosAlerta });
            sendPush({
              title: '🚨 ALERTA CRÍTICA — NOA', body: `${datosAlerta.motivo} · Folio ${datosAlerta.folio || '—'}`,
              tag: 'alerta-critica', url: '/ops-center.html#noa', tipo: 'ALERTA_CRITICA', urgente: true,
            }).catch(() => {});
            alertasStaff.alertarCriticoStaff({ ...datosAlerta, canal: 'llamada' }).catch(e => console.error('[alertasStaff]', e.message));
          } else if (structuredData.estatus_relevante && structuredData.estatus_resumen) {
            const datosEstatus = { folio: structuredData.folio || metadata.folio || null, resumen: structuredData.estatus_resumen };
            pushActividad({ agente: 'NOA', tipo: 'ESTATUS_SEGUIMIENTO', mensaje: `📦 Estatus folio ${datosEstatus.folio || '—'} enviado al equipo`, metadata: datosEstatus });
            alertasStaff.enviarEstatusSeguimiento(datosEstatus).catch(e => console.error('[alertasStaff]', e.message));
          }
        }
      }

      // Reporte (push + email) de cada llamada terminada, salvo la de
      // "carrier ganador" de SOFIA que ya mandó su propio push arriba.
      if (!yaNotificado) {
        sendPush({
          title: `📞 Llamada terminada — ${agenteLabel}`,
          body: `${nombre || telefono || 'Contacto'}${duracionSeg ? ` · ${Math.round(duracionSeg / 60 * 10) / 10} min` : ''}`,
          tag: 'llamada-terminada',
          url: '/',
          tipo: 'LLAMADA_TERMINADA',
        }).catch(() => {});
      }

      notifier.notificarLlamada({
        agente, nombre, telefono, duracionSeg, folio: metadata.folio || null,
        transcript: transcript.slice(0, 1500), resumen,
      }).catch(e => console.error('[notifier llamada]', e.message));
    } catch (e) {
      console.error('[Vapi Webhook]', e.message);
    }
  });
});
// ─────────────────────────────────────────────────────────────────────────────

app.use(auth);

// ── Rol "lector" — acceso a toda la plataforma, pero SOLO de lectura ────────
// Candado real en el servidor, no solo en la pantalla: bloquea cualquier
// método que escriba o dispare una acción (POST/PUT/PATCH/DELETE), sin
// importar si esa ruta en particular tiene su propio soloAdmin/adminUOps o
// no. Se necesitó porque varias rutas (chat de los agentes, GPS, etc.) no
// tenían ningún candado de rol — con este usuario nunca ejecuta nada real.
app.use((req, res, next) => {
  if (req.user?.role === 'lector' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return res.status(403).json({ error: 'Tu acceso es solo de lectura — puedes ver todo, pero no puedes ejecutar ninguna acción.' });
  }
  next();
});

app.use(express.static(path.join(__dirname, 'frontend')));

app.get('/api/me', (req, res) => {
  const { password: _, pin: __, _ts, ...safe } = req.user;
  res.json(safe);
});

// ─── PWA: suscripción push ────────────────────────────────────────────────────
app.post('/api/push/subscribe', express.json(), (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint) return res.status(400).json({ error: 'Suscripción inválida' });
  const exists = pushSubs.some(s => s.endpoint === sub.endpoint);
  if (!exists) { pushSubs.push(sub); savePushSubs(); }
  res.json({ ok: true });
});

app.delete('/api/push/subscribe', express.json(), (req, res) => {
  const { endpoint } = req.body || {};
  pushSubs = pushSubs.filter(s => s.endpoint !== endpoint);
  savePushSubs();
  res.json({ ok: true });
});

// Tokens nativos APNs/FCM desde Capacitor (guardados aparte, para FCM/APNs en el futuro)
const NATIVE_TOKENS_FILE = path.join(__dirname, 'data', 'native-tokens.json');
let nativeTokens = [];
try { nativeTokens = JSON.parse(fs.readFileSync(NATIVE_TOKENS_FILE, 'utf8')); } catch (_) {}

app.post('/api/push/subscribe-native', express.json(), (req, res) => {
  const { token, platform } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Token requerido' });
  const exists = nativeTokens.some(t => t.token === token);
  if (!exists) {
    nativeTokens.push({ token, platform, ts: new Date().toISOString() });
    fs.writeFileSync(NATIVE_TOKENS_FILE, JSON.stringify(nativeTokens));
  }
  console.log(`[NativePush] Token ${platform} registrado`);
  res.json({ ok: true });
});

// ─── Migración única: fusiona sesiones de memoria mal formateadas (04-nov-2026) ──
// Ver memory.js/migrarSesionesKapsoSinUno — corrige el bug de las sesiones
// "wa_sofia_+521..." que no coincidían con la sesión real de Kapso. Se
// dispara una sola vez; correrla de nuevo no hace nada (mergeInto es
// idempotente).
app.post('/api/admin/migrar-sesiones-kapso', (req, res) => {
  const r = memory.migrarSesionesKapsoSinUno();
  res.json({ ok: true, total: r.length, resultado: r });
});

// ─── Simulación de la ronda 9PM — sin mandar nada real (10-nov-2026) ───────
// Arma la lista completa con la plantilla y variables exactas por
// proveedor, para revisar antes de soltarla a los 99 de una vez.
// ─── Difusión urgente a una lista puntual de proveedores (18-nov-2026) ─────
// Pedido explícito del usuario — ej. carga Bonafont Monterrey→Toluca: una
// lista elegida a mano (no la ronda automática de los 99), para un folio/ruta
// específico, con posible urgencia real. Usa el mismo mecanismo que SOFIA ya
// usa automáticamente cuando busca unidad para un folio
// (whatsappProactivo.preguntarDisponibilidad) — plantilla aprobada, nunca
// revela el cliente al proveedor (solo "USO INTERNO" en el contexto que
// SOFIA ve), y guarda el contexto para que si contesta "sí tengo" SOFIA ya
// sepa ruta/unidad/fecha sin volver a preguntar.
app.post('/api/admin/difusion-urgente', soloAdmin, async (req, res) => {
  const { proveedores, ruta, tipo_unidad, fecha_carga, cliente, ignorarCapDiario } = req.body || {};
  if (!Array.isArray(proveedores) || !proveedores.length || !ruta) {
    return res.status(400).json({ error: 'proveedores (array de {nombre, telefono}) y ruta son requeridos' });
  }
  const orden = { ruta, tipo_unidad: tipo_unidad || 'caja seca', fecha_carga: fecha_carga || 'hoy', empresa: cliente || null, ignorarCapDiario: ignorarCapDiario !== false };
  const resultado = [];
  for (const p of proveedores) {
    const telefono = String(p.telefono || '').replace(/\D/g, '');
    if (!telefono || telefono.length < 10) { resultado.push({ nombre: p.nombre, telefono: p.telefono, status: 'telefono_invalido' }); continue; }
    const tel10 = telefono.slice(-10);
    const telE164 = `+52${tel10}`;
    try {
      const r = await whatsappProactivo.preguntarDisponibilidad({ nombre: p.nombre, telefono: telE164 }, orden);
      resultado.push({ nombre: p.nombre, telefono: telE164, status: r?.status || (r ? 'ok' : 'sin_plantilla') });
    } catch (e) {
      resultado.push({ nombre: p.nombre, telefono: telE164, status: 'error', error: e.message });
    }
    await new Promise(r => setTimeout(r, 2500));
  }
  const enviados = resultado.filter(r => r.status === 'ok').length;
  res.json({ ok: true, enviados, total: resultado.length, resultado });
});

app.get('/api/difusion-asignados-manana/simular', soloAdmin, async (req, res) => {
  const r = await difusionAsignadosManana.simularRonda().catch(e => ({ ok: false, motivo: e.message }));
  res.json(r);
});

// ─── Difusión única de presentación de planner (04-nov-2026) ───────────────
// Disparo manual, protegido por el mismo middleware de sesión que el resto
// del portal — un solo POST manda la plantilla "presentacion_sofia_planner"
// a los 78 proveedores con planner humano, una sola vez cada uno (candado
// permanente ya incorporado en difusionPresentacion.js).
app.post('/api/difusion-presentacion/disparar', async (req, res) => {
  const difusionPresentacion = require('./backend/services/difusionPresentacion');
  const r = await difusionPresentacion.dispararManual().catch(e => ({ ok: false, motivo: e.message }));
  res.json(r);
});

// ─── BROADCAST / CAMPAÑAS WHATSAPP ───────────────────────────────────────────
app.get('/api/broadcast/templates', (req, res) => {
  res.json(broadcast.getTemplates());
});

app.get('/api/broadcast/campaigns', (req, res) => {
  res.json(broadcast.listCampaigns());
});

app.post('/api/broadcast/start', (req, res) => {
  const { template, destinatarios } = req.body;
  if (!template || !Array.isArray(destinatarios) || destinatarios.length === 0)
    return res.status(400).json({ error: 'Faltan template o destinatarios' });
  if (destinatarios.length > 1000)
    return res.status(400).json({ error: 'Máximo 1000 destinatarios por campaña' });
  const id = broadcast.startCampaign({ template, destinatarios });
  res.json({ ok: true, id });
});

app.get('/api/broadcast/status/:id', (req, res) => {
  const c = broadcast.getCampaign(req.params.id);
  if (!c) return res.status(404).json({ error: 'Campaña no encontrada' });
  res.json(c);
});

app.post('/api/broadcast/cancel/:id', (req, res) => {
  broadcast.cancelCampaign(req.params.id);
  res.json({ ok: true });
});

// ─── RUTAS ESTÁTICAS ──────────────────────────────────────────────────────
app.get('/simulator', (req, res) => res.sendFile(path.join(__dirname, 'frontend', 'simulator.html')));

app.get('/api/health', async (req, res) => {
  const { pool, saveMessage, getMessages } = require('./backend/services/db');
  let db = 'no conectada';
  if (pool) {
    try { await pool.query('SELECT 1'); db = 'conectada'; }
    catch (e) { db = 'error: ' + e.message; }
  }
  res.json({ ok: true, mode: 'lite', db,
    whatsapp: WA_LIVE ? 'live' : 'stub',
    tts: EL_LIVE ? 'live' : 'stub',
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/metricas', (req, res) => {
  res.json({ folios_activos: 0, folios_hoy: 0, proveedores_activos: 0, alertas_activas: 0 });
});

app.get('/api/sofia/folios', async (req, res) => {
  try {
    res.json((await ordersStore.listarOrdenes()).map(o => o.folio));
  } catch (e) {
    console.error('[sofia/folios]', e.message);
    res.json([]);
  }
});

// Estado de llamadas Vapi por folio
app.get('/api/vapi/estado/:folio', (req, res) => {
  const estado = vapi.obtenerEstadoLlamadas(req.params.folio.toUpperCase());
  if (!estado) return res.status(404).json({ error: 'Sin llamadas registradas para este folio' });
  res.json(estado);
});

// Llamada de prueba manual — usa la misma lógica que SOFIA para negociar con
// proveedores, pero apuntando a un número/nombre arbitrario (para validar la
// config de Vapi sin marcarle a un transportista real).
app.post('/api/vapi/test-call', soloAdmin, async (req, res) => {
  const { telefono, nombre, agente } = req.body || {};
  if (!telefono) return res.status(400).json({ error: 'telefono requerido (formato +52...)' });

  try {
    let resultado;
    if (agente === 'maria' || agente === 'sara') {
      resultado = await vapi.llamarLead({
        id: 'TEST', nombre: nombre || 'Prueba', telefono,
        empresa: 'Empresa de prueba',
        origen: 'Monterrey', destino: 'Ciudad de México',
        tipo_unidad: 'caja seca 53', precio_cotizado: '$18,500 MXN',
      });
    } else if (agente === 'sofia-normal') {
      resultado = await vapi.llamarNormal(nombre || 'Prueba', telefono);
    } else if (agente === 'maria-prospeccion' || agente === 'sara-prospeccion') {
      resultado = await vapi.llamarProspecto({
        nombre: nombre || 'Prueba', telefono, empresa: 'Empresa de prueba', cargo: 'Gerente de Logística',
      });
    } else if (agente === 'noa-chofer') {
      resultado = await vapi.llamarStatusChofer({
        telefono, nombre: nombre || 'Prueba', folio: 'TEST-NOA', ruta: 'Monterrey → Ciudad de México',
      });
    } else if (agente === 'noa-cliente') {
      resultado = await vapi.llamarStatusCliente({
        telefono, nombre: nombre || 'Prueba', folio: 'TEST-NOA', ruta: 'Monterrey → Ciudad de México',
      });
    } else {
      const proveedorPrueba = { id: 'TEST', nombre: nombre || 'Prueba', telefono };
      const ordenPrueba = {
        folio: 'TEST-' + Date.now().toString(36).toUpperCase(),
        ruta: 'Monterrey → Ciudad de México',
        tipo_unidad: 'caja seca 53',
        fecha_carga: new Date().toLocaleDateString('es-MX'),
        tipo_carga: 'prueba de configuración',
        peso_toneladas: '1',
      };
      resultado = await vapi.llamarProveedor(proveedorPrueba, ordenPrueba);
    }
    res.json({ ok: true, resultado });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnóstico: ver la config real (voz, modelo, prompt) de un assistant en Vapi
app.get('/api/vapi/assistant/:id', soloAdmin, async (req, res) => {
  try {
    const data = await vapi.obtenerAssistant(req.params.id);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.patch('/api/vapi/assistant/:id', soloAdmin, async (req, res) => {
  try {
    const data = await vapi.actualizarAssistant(req.params.id, req.body || {});
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/vapi/numeros', soloAdmin, async (req, res) => {
  try {
    const data = await vapi.listarNumeros();
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/vapi/numero/:id', soloAdmin, async (req, res) => {
  try {
    const data = await vapi.obtenerNumero(req.params.id);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/vapi/numero/:id/assistant', soloAdmin, async (req, res) => {
  const { assistantId } = req.body || {};
  if (!assistantId) return res.status(400).json({ error: 'assistantId requerido' });
  try {
    const data = await vapi.asignarAssistantANumero(req.params.id, assistantId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Historial de llamadas (SOFIA/SARA/NOA) guardado en disco
app.get('/api/vapi/llamadas', adminUOps, (req, res) => {
  const agente = req.user?.role === 'lector' ? 'sofia' : req.query.agente;
  res.json(callLog.listar({ agente, limit: Number(req.query.limit) || 200 }));
});

// Setup one-shot: aplica backend/db/schema.sql contra DATABASE_URL — idempotente
// Limpia la memoria del grupo de WhatsApp (2Chat MVP) — útil mientras se
// depura el detector de menciones/reply y queda contexto mal formado guardado.
app.post('/api/admin/limpiar-grupo-wa', soloAdmin, (req, res) => {
  const borrados = grupoWA.limpiar(req.body?.groupUuid);
  res.json({ ok: true, borrados });
});

// Incidentes críticos de NOA — historial + marcar resultado, para que su
// criterio se calibre con lo que de verdad pasó y no solo siga el protocolo.
app.get('/api/admin/incidentes', soloAdmin, (req, res) => {
  res.json(incidentesNOA.listar({ limit: req.query.limit ? Number(req.query.limit) : undefined }));
});

app.post('/api/admin/incidentes/:id/resolver', soloAdmin, (req, res) => {
  const { resultado, notas } = req.body || {};
  if (!['bien', 'mal', 'falsa_alarma'].includes(resultado)) {
    return res.status(400).json({ error: "resultado debe ser 'bien', 'mal' o 'falsa_alarma'" });
  }
  const incidente = incidentesNOA.marcarResultado(req.params.id, resultado, notas);
  if (!incidente) return res.status(404).json({ error: 'Incidente no encontrado' });
  res.json({ ok: true, incidente });
});

app.post('/api/admin/db-migrate', soloAdmin, async (req, res) => {
  try {
    await db.aplicarSchema();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Nueva orden manual — el mismo poder que NUEVA_ORDEN de SARA, pero para
// un cierre real hecho por un humano (teléfono, en persona, fuera del chat).
// Sin esto, SOFIA nunca se entera de un servicio cerrado por el equipo de
// ventas si no pasó por la conversación con SARA — pedido explícito del
// usuario (22-sep-2026). Dispara exactamente la misma cadena que un cierre
// de la IA: guarda el lead, notifica al equipo, persiste la orden, y lanza
// la búsqueda real de transportista (llamadas + WhatsApp) — sujeta a las
// mismas protecciones que todo lo demás (agentPause, límite diario, etc.),
// porque pasa por las mismas funciones de siempre.
app.post('/api/admin/nueva-orden-manual', soloAdmin, async (req, res) => {
  try {
    const { nombre, empresa, telefono, email, rfc, origen, destino, tipo_unidad, tipo_carga, peso_toneladas, precio_cotizado, notas } = req.body || {};
    if (!nombre || !telefono || !origen || !destino) {
      return res.status(400).json({ error: 'nombre, telefono, origen y destino son requeridos' });
    }
    const folio = req.body.folio?.trim() || `OP-ABS-${String(new Date().getFullYear()).slice(-2)}-${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const sid = `manual_${folio}`;

    const lead = leads.add({
      nombre, empresa, telefono, email, rfc, origen, destino, tipo_unidad, tipo_carga, peso_toneladas, precio_cotizado,
      folio, sara_nota: 'cierre_manual_humano', sessionId: sid,
      primer_mensaje: `Orden capturada manualmente por ${req.user?.nombre || req.user?.email || 'admin'}`,
    });

    // Notas del equipo (y, después, las imágenes) → memoria de SARA, SOFIA y NOA
    folioContexto.registrar(folio, { notas, resumen: { empresa: empresa || nombre, origen, destino, tipo_unidad, tipo_carga, telefono }, por: req.user?.nombre || req.user?.email });

    pushActividad({ agente: 'SOLOADMIN', tipo: 'NUEVA_ORDEN', mensaje: `Nueva orden manual ${folio} — ${empresa || nombre}`, sessionId: sid, metadata: { sessionId: sid, capturadaPor: req.user?.nombre || req.user?.email } });
    sendPush({
      title: '🚛 Nueva orden manual',
      body: `${empresa || nombre} · ${origen}→${destino} · Folio ${folio} · capturada por ${req.user?.nombre || req.user?.email || 'admin'}`,
      tag: 'nueva-orden', url: '/', tipo: 'NUEVA_ORDEN', urgente: true,
    }).catch(() => {});

    await ordersStore.guardarOrden(lead).catch(e => console.error('[ordersStore]', e.message));
    contactos.upsertContacto({
      agente: 'maria', tipo: 'cliente',
      nombre_completo: nombre, telefono, email, empresa, tipo_carga, rfc,
      resumen_interaccion: `Folio ${folio} — ${origen} → ${destino} (orden manual)`,
      canal: 'manual',
    }).catch(e => console.error('[contactos]', e.message));

    buscarUnidadParaOrden(lead);
    saraProactivo.enviarConfirmacionVenta(telefono, nombre, folio).catch(e => console.error('[saraProactivo venta]', e.message));

    res.json({ ok: true, folio, lead });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Disponibilidades prometidas por proveedores (recordatorio automático) ──
app.get('/api/disponibilidades', adminUOps, (req, res) => {
  res.json(colocaciones.disponibilidades().filter(d => d.estado === 'pendiente' || d.estado === 'recordada').sort((a, b) => a.fecha.localeCompare(b.fecha)));
});
app.post('/api/disponibilidades/:id/cancelar', soloAdmin, (req, res) => {
  const d = colocaciones.actualizarDisponibilidad(req.params.id, { estado: 'cancelada' });
  if (!d) return res.status(404).json({ error: 'No encontrada' });
  res.json({ ok: true });
});
// Corrección manual — pedido explícito del usuario (31-oct-2026): si SOFIA
// entendió mal la fecha/ruta/unidad que le dio un proveedor, se puede
// corregir aquí en vez de dejarlo mal en el reporte o tener que cancelarlo
// y esperar a que el proveedor lo repita.
app.post('/api/disponibilidades/:id/editar', soloAdmin, (req, res) => {
  const existente = colocaciones.disponibilidades().find(d => d.id === req.params.id);
  if (!existente) return res.status(404).json({ error: 'No encontrada' });
  const { fecha, ruta, unidad, detalle } = req.body || {};
  const parche = {};
  if (fecha !== undefined) {
    if (fecha === '' || fecha === null) parche.fecha = '';
    else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha))) return res.status(400).json({ error: 'Fecha inválida, usa AAAA-MM-DD' });
      if (fecha < colocaciones.fechaMTY()) return res.status(400).json({ error: 'Esa fecha ya pasó' });
      parche.fecha = fecha;
    }
  }
  if (ruta !== undefined) parche.ruta = String(ruta || '').slice(0, 120);
  if (unidad !== undefined) parche.unidad = String(unidad || '').slice(0, 80);
  if (detalle !== undefined) parche.detalle = String(detalle || '').slice(0, 200);
  // Si se corrige la fecha a una nueva, vuelve a quedar pendiente de
  // recordatorio ese día aunque ya se le hubiera avisado por la vieja.
  if (parche.fecha !== undefined && parche.fecha !== existente.fecha) {
    parche.estado = 'pendiente'; parche.recordatorioEn = null; parche.recordatorioPreviaEn = null;
  }
  const d = colocaciones.actualizarDisponibilidad(req.params.id, parche);
  res.json({ ok: true, disponibilidad: d });
});

// Marca una promesa como "ya recordada" SIN mandar ningún mensaje — para
// cuando el proveedor ya recibió el recordatorio por fuera de lo normal
// (ej. el incidente de reenvíos del 05-nov-2026) y no hace falta mandarle
// otro más.
app.post('/api/disponibilidades/:id/marcar-recordado', soloAdmin, (req, res) => {
  const existente = colocaciones.disponibilidades().find(d => d.id === req.params.id);
  if (!existente) return res.status(404).json({ error: 'No encontrada' });
  const d = colocaciones.actualizarDisponibilidad(req.params.id, {
    estado: 'recordada', recordatorioEn: new Date().toISOString(), recordatorioPreviaEn: new Date().toISOString(),
  });
  res.json({ ok: true, disponibilidad: d });
});

// Dashboard de disponibilidad por ruta — pedido explícito del usuario
// (27-oct-2026): filtras por ruta y te dice qué proveedores tienen
// disponibilidad YA, con calificación y perfil de relación, en vez de
// escribirle 1:1 a cada uno para preguntar. La lista sale de lo que los
// proveedores ya le avisaron a SOFIA (DISPONIBILIDAD_RUTA/DISPONIBILIDAD_FUTURA).
app.get('/api/disponibilidades/buscar', adminUOps, async (req, res) => {
  try {
    const origen = String(req.query.origen || '').trim();
    const destino = String(req.query.destino || '').trim();
    if (!origen || !destino) return res.status(400).json({ error: 'origen y destino requeridos' });
    const encontradas = colocaciones.buscarDisponibilidadPorRuta(origen, destino);
    const lista = await Promise.all(encontradas.map(async d => {
      const ct = await contactos.buscarPorTelefono(d.telefono, 'sofia').catch(() => null);
      return {
        id: d.id, telefono: d.telefono, nombre: d.nombre || ct?.nombre_completo || 'Sin nombre',
        empresa: ct?.empresa || null, ruta: d.ruta, unidad: d.unidad || ct?.unidades || null,
        fecha: d.fecha || null, reportadoEn: d.creada,
        puntaje: colocaciones.puntaje(d.telefono), perfilRelacion: ct?.perfil_relacion || null,
        contactoId: ct?.id || null,
      };
    }));
    lista.sort((a, b) => b.puntaje - a.puntaje);
    res.json(lista);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Contexto del folio: notas e imágenes que SARA, SOFIA y NOA ven ──────────
app.post('/api/folios/:folio/adjuntos', soloAdmin, express.raw({ type: 'image/*', limit: '9mb' }), async (req, res) => {
  try {
    if (!folioContexto.obtener(req.params.folio)) return res.status(404).json({ error: 'Folio sin contexto registrado' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Imagen vacía o formato no soportado' });
    const r = await folioContexto.agregarAdjunto(req.params.folio, req.body, String(req.headers['content-type'] || '').split(';')[0], decodeURIComponent(String(req.headers['x-nombre'] || '')));
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/folios/:folio/contexto', adminUOps, (req, res) => {
  const e = folioContexto.publico(folioContexto.obtener(req.params.folio));
  if (!e) return res.status(404).json({ error: 'Sin contexto para ese folio' });
  res.json(e);
});
app.post('/api/folios/:folio/notas', soloAdmin, (req, res) => {
  const t = String((req.body || {}).texto || '').trim();
  if (!t) return res.status(400).json({ error: 'texto requerido' });
  const e = folioContexto.agregarNota(req.params.folio, t, req.user?.nombre || req.user?.email);
  if (!e) return res.status(404).json({ error: 'Folio sin contexto registrado' });
  res.json({ ok: true, notas: e.notas });
});
app.get('/api/folios/:folio/adjuntos/:id', adminUOps, (req, res) => {
  const a = folioContexto.rutaArchivo(req.params.folio, req.params.id);
  if (!a || !require('fs').existsSync(a.ruta)) return res.status(404).json({ error: 'Imagen no encontrada' });
  res.type(a.mime); res.sendFile(a.ruta);
});

// Diagnóstico: guarda una orden sintética vía ordersStore para confirmar
// que la persistencia en Postgres funciona de punta a punta.
app.post('/api/admin/test-orden', soloAdmin, async (req, res) => {
  try {
    const folio = `OP-ABS-${String(new Date().getFullYear()).slice(-2)}-${String(Math.floor(Math.random() * 9000) + 1000)}`;
    const resultado = await ordersStore.guardarOrden({
      folio, nombre: 'Test Diagnóstico', empresa: 'TEST DIAGNOSTICO SA',
      telefono: '8100000000', email: 'test@diagnostico.com', rfc: 'TES010101AAA',
      origen: 'Monterrey', destino: 'Ciudad de México',
      tipo_unidad: 'caja seca 53', tipo_carga: 'prueba', peso_toneladas: '1',
      precio_cotizado: '10000',
    });
    const relectura = await ordersStore.obtenerOrdenPorFolio(folio);
    res.json({ ok: true, folio, guardado: resultado, relectura });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── CONTACTOS (memoria compartida SARA/SOFIA/NOA) ──────────────────────────
app.get('/api/contactos', adminUOps, async (req, res) => {
  // Gabriel (rol "lector") solo ve lo de SOFIA — sin importar qué agente pida.
  let agente = req.user?.role === 'lector' ? 'SOFIA' : (req.query.agente || '').toUpperCase();
  if (agente === 'SARA') agente = 'MARIA'; // alias heredado (contactos.js busca ambos)
  if (!['MARIA', 'SOFIA', 'NOA'].includes(agente)) {
    return res.status(400).json({ error: 'agente requerido: MARIA, SOFIA o NOA' });
  }
  const lista = await contactos.listarPorAgente(agente, { tipo: req.query.tipo, q: req.query.q });
  res.json(lista);
});

app.get('/api/contactos/:id', adminUOps, async (req, res) => {
  const detalle = await contactos.obtenerDetalle(req.params.id);
  if (!detalle) return res.status(404).json({ error: 'Contacto no encontrado' });
  if (req.user?.role === 'lector' && String(detalle.agente_asignado || '').toUpperCase() !== 'SOFIA') {
    return res.status(403).json({ error: 'Solo tienes acceso a los contactos de SOFIA' });
  }
  res.json(detalle);
});

// Alta/edición manual de un contacto — a diferencia de upsertContacto interno
// (que solo dispara cuando un agente cierra un trato real), esto es para que
// el equipo capture directamente nombre/puesto/empresa/teléfono de clientes,
// proveedores u operadores en la pantalla de Base de Datos, sin que exista
// todavía una conversación real de por medio.
app.post('/api/contactos', soloAdmin, async (req, res) => {
  try {
    const { agente, tipo, nombre_completo, puesto, telefono, email, empresa, notas, rutas, unidades } = req.body || {};
    if (!agente || !['maria', 'sara', 'sofia', 'noa'].includes(agente.toLowerCase())) {
      return res.status(400).json({ error: 'agente requerido: maria, sofia o noa' });
    }
    if (!nombre_completo) return res.status(400).json({ error: 'nombre_completo requerido' });
    if (!['cliente', 'proveedor', 'operador'].includes(tipo)) {
      return res.status(400).json({ error: 'tipo requerido: cliente, proveedor u operador' });
    }
    const contacto = await contactos.upsertContacto({
      agente, tipo, nombre_completo, puesto, telefono, email, empresa, notas, rutas, unidades,
      resumen_interaccion: 'Alta/edición manual desde Base de Datos', canal: 'manual',
    });
    res.json(contacto);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/contactos/:id/rutas', soloAdmin, async (req, res) => {
  try {
    const c = await contactos.actualizarRutas(req.params.id, (req.body || {}).rutas);
    if (!c) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true, rutas: c.rutas || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/contactos/:id/unidades', soloAdmin, async (req, res) => {
  try {
    const c = await contactos.actualizarUnidades(req.params.id, (req.body || {}).unidades);
    if (!c) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true, unidades: c.unidades || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Perfil de prioridad/urgencia de un cliente — pedido explícito del usuario
// (26-oct-2026): marcar clientes "top5" para que SOFIA busque proveedores
// con urgencia real, no "ahí se va" (ver sofiaOperacion.js/contactos.js).
app.put('/api/contactos/:id/prioridad', soloAdmin, async (req, res) => {
  try {
    const c = await contactos.actualizarPrioridad(req.params.id, (req.body || {}).prioridad);
    if (!c) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true, prioridad: c.prioridad || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/contactos/:id/exigencia-calidad', soloAdmin, async (req, res) => {
  try {
    const c = await contactos.actualizarExigenciaCalidad(req.params.id, (req.body || {}).exigencia_calidad);
    if (!c) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true, exigencia_calidad: c.exigencia_calidad || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/contactos/:id/sla-urgencia', soloAdmin, async (req, res) => {
  try {
    const c = await contactos.actualizarSlaUrgencia(req.params.id, (req.body || {}).sla_urgencia);
    if (!c) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true, sla_urgencia: c.sla_urgencia || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Planner humano (Claudia/Gabriel/Yamilet/Abigail) dueño de este proveedor —
// pedido explícito del usuario (03-nov-2026): SOFIA se presenta como
// "asistente de [planner]" — ver bloqueContactoConocido() en contactos.js.
app.put('/api/contactos/:id/planner', soloAdmin, async (req, res) => {
  try {
    const c = await contactos.actualizarPlanner(req.params.id, (req.body || {}).planner_asignado);
    if (!c) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true, planner_asignado: c.planner_asignado || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Manual de calidad en PDF — pedido explícito del usuario (26-oct-2026): el
// equipo sube el PDF y Claude lo lee directo, sin que nadie tenga que
// transcribirlo a mano (ver contactos.js: analizarManualCalidad).
app.post('/api/contactos/:id/manual-calidad', soloAdmin, express.raw({ type: 'application/pdf', limit: '15mb' }), async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'PDF vacío o formato no soportado (solo application/pdf)' });
    const r = await contactos.subirManualCalidad(req.params.id, req.body);
    if (!r.ok) return res.status(r.motivo === 'contacto_no_encontrado' ? 404 : 422).json({ error: r.motivo === 'no_es_manual' ? 'El PDF no parece ser un manual de calidad/requisitos — revísalo y vuelve a intentar' : 'Contacto no encontrado' });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Borrado permanente de un cliente/proveedor de la Base de Datos — pedido
// explícito del usuario (23-oct-2026): para proveedores/clientes que ya no
// trabajan con ABSTORAGES, no solo marcarlos inactivos.
app.delete('/api/contactos/:id', soloAdmin, async (req, res) => {
  try {
    const borrado = await contactos.eliminarContacto(req.params.id);
    if (!borrado) return res.status(404).json({ error: 'Contacto no encontrado' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Baneo manual por teléfono (18-nov-2026) — pedido explícito del usuario
// para un proveedor que quedó mal con un cliente (nunca se detectó por las
// reglas automáticas de phoneBanlist.js, que solo banean por intento de
// fuga/ataque). Banea el número para las 3 IA (nunca más se le contesta,
// ni se le vuelve a escribir) y, si existe en la Base de Datos, lo borra.
app.post('/api/admin/banear-telefono', soloAdmin, async (req, res) => {
  const { telefono, motivo } = req.body || {};
  if (!telefono) return res.status(400).json({ error: 'telefono requerido' });
  try {
    await phoneBanlist.banear({ telefono, motivo: motivo || `Baneado manualmente por ${req.user?.nombre || req.user?.email || 'admin'}`, agente: 'manual' });
    const contacto = await contactos.buscarPorTelefono(telefono, 'sofia') || await contactos.buscarPorTelefono(telefono, 'maria') || await contactos.buscarPorTelefono(telefono, 'noa');
    let borrado = false;
    if (contacto) borrado = !!(await contactos.eliminarContacto(contacto.id));
    res.json({ ok: true, baneado: true, contactoEncontrado: !!contacto, borrado });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ─── Colocaciones de SOFIA: ofertas, aprobación, ranking, sugerencias, KPIs ───
app.get('/api/colocaciones', adminUOps, (req, res) => {
  const lista = colocaciones.todas().sort((a, b) => new Date(b.creada) - new Date(a.creada)).slice(0, 100)
    .map(c => ({ ...c, comparativo: colocaciones.comparativo(c), checklist_estado: c.estado === 'colocado' ? colocaciones.estadoChecklist(c) : [] }));
  res.json(lista);
});
// Monitoreo de NOA — viajes ya colocados y en tránsito, ordenados de más a
// menos riesgo (exception-first). Mismo origen de datos que /api/colocaciones,
// solo que acá va el cálculo de riesgo/anomalías del motor de NOA.
app.get('/api/noa/monitoreo', adminUOps, (req, res) => res.json(noaMonitoreo.viajesMonitoreados()));

// Posición aproximada cuando un folio real no tiene GPS capturado —
// geocodifica origen/destino (texto "Ciudad, Estado") y coloca el punto
// según qué tan avanzado va el viaje. Nunca se presenta como GPS real —
// el que la llama debe marcar gpsAproximado:true en la respuesta.
async function geocodificarEntrePuntos(origenTxt, destinoTxt, fraccion) {
  try {
    const [org, dst] = await Promise.all([geocode.forwardGeocode(origenTxt), geocode.forwardGeocode(destinoTxt)]);
    if (!org && !dst) return null;
    if (!org) return { lat: dst.lat, lng: dst.lng };
    if (!dst) return { lat: org.lat, lng: org.lng };
    return { lat: org.lat + (dst.lat - org.lat) * fraccion, lng: org.lng + (dst.lng - org.lng) * fraccion };
  } catch (e) {
    console.error(`[api/noa/mapa] Error geocodificando "${origenTxt}" → "${destinoTxt}":`, e.message);
    return null;
  }
}

// Ruta real (sigue carreteras, no línea recta) entre origen y destino —
// OSRM público (project-osrm.org), gratis y sin API key. Es el servidor
// demo de OSRM, pensado para pruebas, no para tráfico pesado de producción
// — aceptable aquí porque son pocas rutas (origen-destino se repite mucho
// entre folios) y queda cacheado por par de ciudades, no por folio.
const _cacheRutas = new Map();
async function obtenerRutaCarretera(origenTxt, destinoTxt) {
  const clave = `${origenTxt}|${destinoTxt}`.toLowerCase();
  if (_cacheRutas.has(clave)) return _cacheRutas.get(clave);
  try {
    const [org, dst] = await Promise.all([geocode.forwardGeocode(origenTxt), geocode.forwardGeocode(destinoTxt)]);
    if (!org || !dst) { _cacheRutas.set(clave, null); return null; }
    const url = `https://router.project-osrm.org/route/v1/driving/${org.lng},${org.lat};${dst.lng},${dst.lat}?overview=full&geometries=geojson`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`OSRM ${r.status}`);
    const data = await r.json();
    const coords = data?.routes?.[0]?.geometry?.coordinates;
    if (!coords?.length) { _cacheRutas.set(clave, null); return null; }
    const ruta = coords.map(([lng, lat]) => [lat, lng]); // Leaflet quiere [lat,lng], GeoJSON da [lng,lat]
    _cacheRutas.set(clave, ruta);
    return ruta;
  } catch (e) {
    console.error(`[api/noa/mapa] Error obteniendo ruta "${origenTxt}" → "${destinoTxt}":`, e.message);
    _cacheRutas.set(clave, null);
    return null;
  }
}

// Mapa de flota — misma fuente de datos REAL que ya usa el banner de
// arriba y el resto del panel NOA (tms.foliosActivosNOA() vía mapFolio(),
// no la base interna de SOFIA en colocaciones.js — esa casi nunca tiene
// folios porque la mayoría de las operaciones no pasan por el flujo de
// búsqueda de SOFIA). Reusa _foliosCache si ya está caliente (la propia
// página ya llama a /api/noa/folios al cargar); si no, lo arma aquí mismo.
app.get('/api/noa/mapa', adminUOpsOCliente, async (req, res) => {
  try {
    let folios = _foliosCache?.data || [];
    if (!folios.length && tms.ENABLED) {
      try {
        const activos = await tms.foliosActivosNOA();
        if (activos?.length) {
          folios = activos.map(mapFolio);
          await Promise.all(folios.map(async f => {
            if (!gpsProviders.esUrlSoportada(f.gps.url)) return;
            const ubic = await gpsProviders.obtenerUbicacion(f.gps.url, { conDireccion: false }).catch(() => null);
            if (ubic) { f.gps.la = ubic.lat; f.gps.ln = ubic.lng; }
          }));
          _foliosCache = { data: folios, ts: new Date().toISOString() };
        }
      } catch (e) { console.error('[api/noa/mapa] Error consultando TMS:', e.message); }
    }

    if (req.user?.role === 'cliente') {
      folios = folios.filter(f => auth.folioEsDelCliente(f.cl, req.user.empresa));
    }

    const FRACCION_POR_ESTADO = { EN_CARGA: 0, EN_TRANSITO: 0.5, DETENIDA: 0.5, EN_DESTINO: 1 };
    const resultados = await Promise.allSettled(folios.map(async f => {
      const base = { folio: f.id, origen: f.or, destino: f.de, empresa: f.cl, ganador: f.pv, severidad: f.al || 'NORMAL', decisionSummary: f.inc || null };
      const ruta = (f.or && f.de) ? await obtenerRutaCarretera(f.or, f.de) : null;
      if (f.gps?.la != null && f.gps?.ln != null) {
        return { ...base, gpsLat: f.gps.la, gpsLng: f.gps.ln, gpsAproximado: false, ruta };
      }
      if (!f.or || !f.de) return { ...base, gpsLat: null, gpsLng: null, ruta: null };
      const aprox = await geocodificarEntrePuntos(f.or, f.de, FRACCION_POR_ESTADO[f.st] ?? 0.5);
      if (aprox) return { ...base, gpsLat: aprox.lat, gpsLng: aprox.lng, gpsAproximado: true, ruta };
      return { ...base, gpsLat: null, gpsLng: null, ruta: null };
    }));
    res.json(resultados.filter(r => r.status === 'fulfilled').map(r => r.value));
  } catch (e) {
    console.error('[api/noa/mapa]', e.message);
    res.status(500).json([]);
  }
});

// Episodios de riesgo (para marcar "fue real" / "fue ruido" y calibrar los
// umbrales del motor de monitoreo — ver noaRiskFeedback.js).
app.get('/api/noa/riesgo-episodios', adminUOps, (req, res) => {
  res.json(noaRiskFeedback.listar({ folio: req.query.folio || undefined, limit: req.query.limit ? Number(req.query.limit) : undefined }));
});
app.post('/api/noa/riesgo-episodios/:id/feedback', adminUOps, express.json(), (req, res) => {
  const { feedback } = req.body || {};
  if (!['real', 'ruido'].includes(feedback)) return res.status(400).json({ error: 'feedback debe ser "real" o "ruido"' });
  const ep = noaRiskFeedback.marcarFeedback(req.params.id, feedback);
  if (!ep) return res.status(404).json({ error: 'Episodio no encontrado' });
  res.json(ep);
});
app.post('/api/colocaciones/:folio/aprobar', soloAdmin, async (req, res) => {
  try {
    const { tel, manual, precio } = req.body || {};
    const r = await sofiaOperacion.aprobar(req.params.folio, { tel, manual, precio: precio ? Number(precio) : undefined, aprobadoPor: req.user?.nombre || req.user?.email });
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// FASE 4.5 — ver la propuesta de distribución generada para un folio
// multi-unidad (capacityAllocation.js, Fase 4). Solo lectura.
app.get('/api/colocaciones/:folio/propuesta-distribucion', adminUOps, (req, res) => {
  const p = capacityAllocation.obtenerPropuesta(req.params.folio.toUpperCase());
  if (!p) return res.status(404).json({ error: 'No hay ninguna propuesta de distribución guardada para este folio' });
  res.json(p);
});
// Confirma la propuesta YA generada — una reserva real por proveedor, vía
// capacityCommitmentManager.js (lock transaccional, Fase 3). Nunca se
// confirma automáticamente: este botón es el único camino, igual que
// /aprobar para el caso de un solo proveedor.
app.post('/api/colocaciones/:folio/confirmar-distribucion', soloAdmin, async (req, res) => {
  try {
    const folio = req.params.folio.toUpperCase();
    const r = await capacityAllocation.confirmarPropuestaGuardada(folio);
    if (r.motivo === 'propuesta_no_encontrada') return res.status(404).json({ error: 'No hay ninguna propuesta de distribución guardada para este folio' });
    if (r.motivo === 'ya_confirmada') return res.status(400).json({ error: 'Esta propuesta ya se había confirmado antes' });
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Detener por completo la difusión de un folio — no se le vuelve a mandar
// nada a ningún proveedor más (mismo mecanismo que DETENER_BUSQUEDA cuando
// alguien del equipo se lo avisa a SOFIA por WhatsApp, aquí es un botón).
app.post('/api/colocaciones/:folio/detener', soloAdmin, async (req, res) => {
  try {
    const quien = req.user?.nombre || req.user?.email || 'el equipo';
    const r = sofiaOperacion.detenerBusquedaPorEquipo(String(req.params.folio || '').toUpperCase(), quien);
    if (!r.ok) return res.status(400).json({ error: r.motivo === 'no_existe' ? 'Folio no encontrado' : 'Este folio ya no está en búsqueda activa' });
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/proveedores/ranking', adminUOps, (req, res) => res.json(colocaciones.ranking()));
app.get('/api/proveedores/:telefono/desempeno', adminUOps, (req, res) => res.json(colocaciones.estadisticas(req.params.telefono)));
// Historial real de WhatsApp con SOFIA para este proveedor — pedido explícito
// del usuario (30-oct-2026): al dar clic en las tarjetas de desempeño, ver
// fecha y texto exacto de cada intercambio, no solo el número agregado.
// El teléfono guardado en cada contacto puede venir en distintos formatos
// (Twilio normaliza con "521...", Kapso con "52..." tal cual) — se prueban
// las dos llaves de sesión posibles y se fusiona lo que haya en cada una.
app.get('/api/proveedores/:telefono/historial-sofia', adminUOps, (req, res) => {
  const crudo = String(req.params.telefono || '').replace(/\D/g, '');
  const diez = crudo.slice(-10);
  const candidatos = [
    `wa_sofia_${whatsappProactivo.normalizarE164(crudo)}`, // formato Twilio: +521XXXXXXXXXX
    `wa_sofia_+52${diez}`,                                  // formato Kapso: +52XXXXXXXXXX
  ];
  const vistos = new Set();
  let historial = [];
  for (const id of candidatos) {
    for (const m of memory.getFullHistory(id)) {
      const clave = m.ts + '|' + m.role;
      if (vistos.has(clave)) continue;
      vistos.add(clave);
      historial.push(m);
    }
  }
  historial.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  res.json({ historial });
});
// Scorecard de cliente — % de entregas a tiempo, sacado del TMS real
// (Cita de Descarga vs. Llegada a descarga de servicios ya concluidos).
app.get('/api/clientes/:empresa/desempeno', adminUOps, async (req, res) => {
  if (!tms.ENABLED) return res.json(null);
  try { res.json(await tms.desempenoCliente(req.params.empresa)); }
  catch (e) { console.error('[api/clientes/desempeno]', e.message); res.json(null); }
});

app.get('/api/candidatos-proveedor', adminUOps, (req, res) => res.json(candidatosProveedor.listar(req.query.estado === 'todas' ? null : 'pendiente')));
app.post('/api/candidatos-proveedor/:id/resolver', soloAdmin, async (req, res) => {
  try {
    const c = candidatosProveedor.obtener(req.params.id);
    if (!c || c.estado !== 'pendiente') return res.status(404).json({ error: 'Candidato no encontrado o ya resuelto' });
    if (req.body?.aprobar) {
      await contactos.upsertContacto({ agente: 'sofia', tipo: 'proveedor', nombre_completo: c.nombre || c.telefono, telefono: c.telefono, empresa: c.empresa || null, rutas: c.rutas || '', unidades: c.unidades || '', resumen_interaccion: c.resumen || 'Alta vía anuncio — aprobado por el equipo', canal: 'whatsapp' });
    }
    candidatosProveedor.resolver(c.id, req.body?.aprobar ? 'aprobado' : 'rechazado');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/sugerencias-proveedor', adminUOps, (req, res) => res.json(colocaciones.sugerencias(req.query.estado === 'todas' ? null : 'pendiente')));
app.post('/api/sugerencias-proveedor/:id/resolver', soloAdmin, async (req, res) => {
  try {
    const s = colocaciones.sugerencias(null).find(x => x.id === req.params.id);
    if (!s || s.estado !== 'pendiente') return res.status(404).json({ error: 'Sugerencia no encontrada o ya resuelta' });
    if (req.body?.aprobar) {
      const c = await contactos.buscarPorTelefono(s.telefono, 'sofia');
      if (!c) return res.status(404).json({ error: 'No encuentro al proveedor en la Base de Datos' });
      const lista = t => String(t || '').split(/[,;\n]+/).map(x => x.trim()).filter(Boolean);
      const esta = (arr, v) => arr.some(x => x.toLowerCase() === v.toLowerCase());
      if (s.tipo === 'ruta_agregar') { const a = lista(c.rutas); if (!esta(a, s.valor)) a.push(s.valor); await contactos.actualizarRutas(c.id, a.join(', ')); }
      else if (s.tipo === 'ruta_quitar') await contactos.actualizarRutas(c.id, lista(c.rutas).filter(x => x.toLowerCase() !== s.valor.toLowerCase()).join(', '));
      else if (s.tipo === 'unidad_agregar') { const a = lista(c.unidades); if (!esta(a, s.valor)) a.push(s.valor); await contactos.actualizarUnidades(c.id, a.join(', ')); }
    }
    colocaciones.resolverSugerencia(s.id, req.body?.aprobar ? 'aprobada' : 'descartada');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/kpis/sofia', adminUOps, async (req, res) => { try { res.json(await kpisSofia.vista()); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/kpis/sofia/enviar', soloAdmin, async (req, res) => { try { res.json(await kpisSofia.enviar()); } catch (e) { res.status(500).json({ error: e.message }); } });

// Manda el reporte de disponibilidad ahora mismo, con datos reales — para
// probarlo sin tener que esperar a las 7:00 AM o a las 19:05.
app.get('/api/reporte-disponibilidad', adminUOps, async (req, res) => { try { res.json(reporteDisponibilidad.listaDisponibles()); } catch (e) { res.status(500).json({ error: e.message }); } });
app.post('/api/reporte-disponibilidad/enviar', soloAdmin, async (req, res) => { try { res.json(await reporteDisponibilidad.enviar()); } catch (e) { res.status(500).json({ error: e.message }); } });

// Lista de plantillas aprobadas por Meta que un agente tiene permitido usar —
// única fuente de verdad, la misma que valida /api/contactos/:id/plantilla.
app.get('/api/plantillas-aprobadas', adminUOps, (req, res) => {
  res.json(plantillasAprobadas.listarPorAgente(req.query.agente));
});

// Envía una plantilla YA APROBADA a un contacto guardado — nunca texto libre.
// Si el ContentSid no está en la lista permitida para el agente del contacto,
// se rechaza de plano, sin excepción ("Disculpa pero esa funcionalidad no te
// la puedo cumplir" es la misma regla, aplicada aquí en código).
app.post('/api/contactos/:id/plantilla', soloAdmin, async (req, res) => {
  try {
    const { contentSid, variables } = req.body || {};
    if (!contentSid) return res.status(400).json({ error: 'contentSid requerido' });

    const contacto = await contactos.obtenerDetalle(req.params.id);
    if (!contacto) return res.status(404).json({ error: 'Contacto no encontrado' });
    if (!contacto.telefono) return res.status(400).json({ error: 'Este contacto no tiene teléfono guardado' });

    const agente = (contacto.agente_asignado || '').toLowerCase();
    if (agentPause.estaPausado(agente)) {
      return res.status(423).json({ error: `${agente.toUpperCase()} está pausada — no puede contactar a nadie por ahora.` });
    }
    const limiteManual = outboundRateLimit.registrarYVerificar(agente);
    if (!limiteManual.permitido) {
      return res.status(429).json({ error: `${agente.toUpperCase()} alcanzó su límite diario de contactos (${limiteManual.count}/${limiteManual.limite}).` });
    }
    const plantilla = plantillasAprobadas.buscarPlantilla(agente, contentSid);
    if (!plantilla) {
      return res.status(403).json({ error: 'Esa plantilla no está aprobada para este agente — no se puede enviar.' });
    }

    // Ya se le había mandado esta plantilla antes por algún camino — aquí SÍ se
    // permite repetirla, porque este botón es exactamente "el equipo la pide a
    // mano". Solo se avisa, para que quien la manda lo sepa.
    const yaSeHabiaEnviado = whatsappProactivo.yaSeEnvio(agente, contacto.telefono, contentSid);

    const from = WA_NUMBERS[agente === 'sara' ? 'maria' : agente] || TWILIO_WA_FROM; // 'sara' = alias heredado
    if (!TWILIO_SID || !TWILIO_TOKEN || !from) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const body = new URLSearchParams({
      From: `whatsapp:${from}`,
      To:   `whatsapp:${contacto.telefono.replace(/^whatsapp:/, '')}`,
      ContentSid: contentSid,
      ContentVariables: JSON.stringify(variables || {}),
    });
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${auth}` },
      body,
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 400)}` });

    monitoringControl.reportarContactoSaliente({ agente, canal: 'whatsapp_plantilla', destinatario: contacto.telefono, detalle: { contentSid, origen: 'base-de-datos-manual' } });
    // Se registra en la MISMA sesión que usa el webhook (wa_<agente>_+521…) —
    // sin esto, cuando el proveedor contesta, la IA no sabe qué le mandamos y
    // responde como si fuera un desconocido (pasó con Aziel el 24-sep-2026).
    try {
      const d = String(contacto.telefono).replace(/\D/g, '');
      const telSesion = d.length >= 10 ? `+521${d.slice(-10)}` : `+${d}`;
      const textoEnviado = (plantilla.texto || '').replace(/\{\{(\d+)\}\}/g, (m, n) => (variables || {})[n] || '');
      if (textoEnviado) memory.addMessage(agente === 'noa' ? `wa_${telSesion}` : `wa_${agente === 'sara' ? 'maria' : agente}_${telSesion}`, 'assistant', textoEnviado); // contactos viejos traen agente_asignado 'SARA'
    } catch (e) { console.error('[plantilla manual] No se pudo registrar en memoria:', e.message); }
    await contactos.upsertContacto({
      agente, telefono: contacto.telefono,
      resumen_interaccion: `Plantilla "${plantilla.nombre}" enviada manualmente desde Base de Datos`,
      canal: 'whatsapp-plantilla',
    });
    // Queda registrada en el mismo candado que usa el envío automático — así
    // SOFIA/SARA/NOA nunca la repiten por su cuenta después de esta.
    whatsappProactivo.marcarComoEnviada(agente, contacto.telefono, contentSid);

    res.json({ ok: true, twilio: JSON.parse(resp), yaSeHabiaEnviado });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Envío masivo de plantillas aprobadas (ver services/envioMasivo.js) ─────
const envioMasivo = require('./backend/services/envioMasivo');
app.post('/api/contactos/masivo/previsualizar', soloAdmin, async (req, res) => {
  try {
    const { agente, ids, contentSid, variables, modoNombre } = req.body || {};
    if (!['maria', 'sara', 'sofia', 'noa'].includes(String(agente || '').toLowerCase())) return res.status(400).json({ error: 'agente requerido' });
    res.json(await envioMasivo.previsualizar({ agente: agente.toLowerCase(), ids, contentSid, variables, modoNombre }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/contactos/masivo/enviar', soloAdmin, async (req, res) => {
  try {
    const { agente, ids, contentSid, variables, modoNombre, confirmar } = req.body || {};
    if (!['maria', 'sara', 'sofia', 'noa'].includes(String(agente || '').toLowerCase())) return res.status(400).json({ error: 'agente requerido' });
    res.json(await envioMasivo.iniciar({ agente: agente.toLowerCase(), ids, contentSid, variables, modoNombre, confirmar, por: req.user?.nombre || req.user?.email }));
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get('/api/contactos/masivo/:id', soloAdmin, (req, res) => {
  const t = envioMasivo.estado(req.params.id);
  if (!t) return res.status(404).json({ error: 'Envío no encontrado' });
  res.json(t);
});

// Dispara una llamada real (Vapi) a un contacto guardado.
app.post('/api/contactos/:id/llamar', soloAdmin, async (req, res) => {
  try {
    const contacto = await contactos.obtenerDetalle(req.params.id);
    if (!contacto) return res.status(404).json({ error: 'Contacto no encontrado' });
    if (!contacto.telefono) return res.status(400).json({ error: 'Este contacto no tiene teléfono guardado' });

    const agenteContacto = (contacto.agente_asignado || '').toLowerCase();
    if (agentPause.estaPausado(agenteContacto)) {
      return res.status(423).json({ error: `${agenteContacto.toUpperCase()} está pausada — no puede contactar a nadie por ahora.` });
    }
    const limiteLlamada = outboundRateLimit.registrarYVerificar(agenteContacto);
    if (!limiteLlamada.permitido) {
      return res.status(429).json({ error: `${agenteContacto.toUpperCase()} alcanzó su límite diario de contactos (${limiteLlamada.count}/${limiteLlamada.limite}).` });
    }

    // Proveedor de SOFIA: llamada con SU voz y trato de amigo (saludo por
    // default; solo habla de trabajo si se indica un motivo). Con "Sr. …" en
    // las notas se usa ese trato. Los demás contactos siguen igual que antes.
    let resultado;
    if (agenteContacto === 'sofia' && contacto.tipo === 'proveedor') {
      const trato = (contacto.notas || '').match(/"(Sr\.?\s[^"]+)"/);
      resultado = await vapi.llamarNormal(trato ? trato[1] : contacto.nombre_completo.split(' ')[0], contacto.telefono, { motivo: (req.body?.motivo || '').trim() || null });
    } else {
      resultado = await vapi.llamarProspecto({
        nombre: contacto.nombre_completo, telefono: contacto.telefono,
        empresa: contacto.empresa, cargo: contacto.puesto,
      });
    }
    monitoringControl.reportarContactoSaliente({ agente: agenteContacto, canal: 'llamada', destinatario: contacto.telefono, detalle: { origen: 'base-de-datos-manual' } });

    await contactos.upsertContacto({
      agente: contacto.agente_asignado, telefono: contacto.telefono,
      resumen_interaccion: 'Llamada disparada manualmente desde Base de Datos',
      canal: 'llamada',
    });

    res.json({ ok: true, resultado });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnóstico: crea un contacto sintético para probar la persistencia sin
// depender de que un agente cierre una venta/acuerdo real en una prueba.
app.post('/api/admin/test-contacto', soloAdmin, async (req, res) => {
  try {
    const agente = (req.body?.agente || 'maria').toLowerCase();
    const contacto = await contactos.upsertContacto({
      agente, tipo: req.body?.tipo || 'cliente',
      nombre_completo: 'Contacto de Prueba', telefono: '8199999999',
      email: 'test@contacto.com', empresa: 'EMPRESA PRUEBA SA',
      tipo_carga: 'prueba', resumen_interaccion: 'Interacción de prueba generada por diagnóstico',
      canal: 'chat',
    });
    res.json({ ok: true, contacto });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnóstico: manda un WhatsApp de texto libre real vía Twilio (no
// plantilla) — solo funciona si el destinatario ya escribió primero al
// número de ese agente en las últimas 24h (regla de Meta/WhatsApp), si no
// Twilio lo rechaza. Útil para probar que un número de Twilio sí manda
// texto libre dentro de la ventana de servicio al cliente.
app.post('/api/admin/test-whatsapp-libre', soloAdmin, async (req, res) => {
  try {
    const { to, texto, agente } = req.body || {};
    if (!to || !texto) return res.status(400).json({ error: 'to y texto son requeridos' });
    await sendWhatsApp(to, texto, (agente || 'sofia').toLowerCase());
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnóstico: dispara una plantilla real de Twilio Content API a UN
// destinatario específico — para confirmar en vivo que una plantilla ya
// aprobada por Meta de verdad manda el mensaje, sin tener que esperar a
// que el flujo real (leads/incidentes/folios) la dispare sola.
// Prueba rápida de correo — para diagnosticar problemas de credenciales de
// Gmail sin tener que esperar a que dispare una alerta real (10-nov-2026).
// A diferencia de notifier.notificarAlerta (que atrapa el error y solo lo
// loguea), esta ruta SÍ regresa el error real de Gmail en la respuesta.
app.post('/api/admin/test-email', soloAdmin, async (req, res) => {
  const r = await notifier.probarCorreo().catch(e => ({ ok: false, error: e.message }));
  res.json(r);
});

app.post('/api/admin/test-plantilla', soloAdmin, async (req, res) => {
  try {
    const { to, contentSid, variables, agente } = req.body || {};
    if (!to || !contentSid) return res.status(400).json({ error: 'to y contentSid son requeridos' });
    const agenteTP = (agente || 'maria').toLowerCase();
    const from = WA_NUMBERS[agenteTP === 'sara' ? 'maria' : agenteTP] || TWILIO_WA_FROM;
    if (!TWILIO_SID || !TWILIO_TOKEN || !from) return res.status(400).json({ error: 'Faltan credenciales de Twilio o número del agente' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const body = new URLSearchParams({
      From: `whatsapp:${from}`,
      To:   `whatsapp:${to.replace(/^whatsapp:/, '')}`,
      ContentSid: contentSid,
      ContentVariables: JSON.stringify(variables || {}),
    });
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${auth}` },
      body,
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 400)}` });
    res.json({ ok: true, twilio: JSON.parse(resp) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnóstico: consulta el estatus real de un mensaje ya mandado por SID —
// "queued" en la respuesta inmediata no garantiza que se haya entregado,
// esto sí dice si falló y por qué (delivered/failed/undelivered + código
// de error real de Twilio/Meta).
app.get('/api/admin/estatus-mensaje/:sid', soloAdmin, async (req, res) => {
  try {
    if (!TWILIO_SID || !TWILIO_TOKEN) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages/${req.params.sid}.json`, {
      headers: { 'Authorization': `Basic ${auth}` },
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 400)}` });
    const m = JSON.parse(resp);
    res.json({ status: m.status, error_code: m.error_code, error_message: m.error_message, from: m.from, to: m.to, date_updated: m.date_updated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Diagnóstico: lista los últimos mensajes de Twilio hacia un número — para
// encontrar el SID de un mensaje mandado por una vía que no lo devuelve
// (ej. sendWhatsApp/texto libre) y así poder consultar su estatus real.
app.get('/api/admin/mensajes-recientes/:to', soloAdmin, async (req, res) => {
  try {
    if (!TWILIO_SID || !TWILIO_TOKEN) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const to = `whatsapp:${req.params.to.replace(/^whatsapp:/, '')}`;
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json?To=${encodeURIComponent(to)}&PageSize=5`, {
      headers: { 'Authorization': `Basic ${auth}` },
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 400)}` });
    const data = JSON.parse(resp);
    res.json((data.messages || []).map(m => ({
      sid: m.sid, status: m.status, error_code: m.error_code, from: m.from,
      body: (m.body || '').slice(0, 60), date_created: m.date_created,
    })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Plantillas WhatsApp (Twilio Content API) — recuperar/recrear las que
// quedaron huérfanas del WABA (error 63027, "Template does not exist for a
// language and locale"). El recurso Content en sí sigue vivo en la cuenta de
// Twilio aunque la aprobación de WhatsApp haya quedado huérfana — se puede
// leer su texto exacto para no tener que re-teclearlo de memoria.
const TWILIO_CONTENT_BASE = 'https://content.twilio.com/v1/Content';

app.get('/api/admin/plantilla/:contentSid', soloAdmin, async (req, res) => {
  try {
    if (!TWILIO_SID || !TWILIO_TOKEN) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const r = await fetch(`${TWILIO_CONTENT_BASE}/${req.params.contentSid}`, {
      headers: { 'Authorization': `Basic ${auth}` },
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 500)}` });
    res.json(JSON.parse(resp));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Categoría (Marketing/Utility/Authentication) con la que Meta aprobó una
// plantilla — vive en el sub-recurso de ApprovalRequests, no en el Content
// principal. Hace falta saberla antes de recrear una plantilla: si se
// resomete con una categoría distinta a la que ya había pasado revisión, se
// arriesga un rechazo o una re-clasificación no deseada.
app.get('/api/admin/plantilla-aprobacion/:contentSid', soloAdmin, async (req, res) => {
  try {
    if (!TWILIO_SID || !TWILIO_TOKEN) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const r = await fetch(`${TWILIO_CONTENT_BASE}/${req.params.contentSid}/ApprovalRequests`, {
      headers: { 'Authorization': `Basic ${auth}` },
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 500)}` });
    res.json(JSON.parse(resp));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Crea un nuevo Content resource (plantilla) desde cero — no reutiliza el
// Content viejo/huérfano porque su historial de aprobación quedó ligado al
// WABA anterior; hay que someter uno nuevo. friendlyName debe ser único por
// cuenta de Twilio.
app.post('/api/admin/plantilla-crear', soloAdmin, async (req, res) => {
  try {
    const { friendlyName, language, body, variables } = req.body || {};
    if (!friendlyName || !body) return res.status(400).json({ error: 'friendlyName y body son requeridos' });
    if (!TWILIO_SID || !TWILIO_TOKEN) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const payload = {
      friendly_name: friendlyName,
      language: language || 'es_MX',
      variables: variables || {},
      types: { 'twilio/text': { body } },
    };
    const r = await fetch(TWILIO_CONTENT_BASE, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${auth}` },
      body: JSON.stringify(payload),
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 500)}` });
    res.json(JSON.parse(resp));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Somete un Content resource a aprobación de WhatsApp/Meta — a partir de
// aquí ya no es reversible sin gastar otro ciclo de revisión, por eso es un
// paso aparte y explícito, nunca automático dentro de plantilla-crear.
app.post('/api/admin/plantilla-someter', soloAdmin, async (req, res) => {
  try {
    const { contentSid, name, category } = req.body || {};
    if (!contentSid || !name) return res.status(400).json({ error: 'contentSid y name son requeridos' });
    if (!TWILIO_SID || !TWILIO_TOKEN) return res.status(400).json({ error: 'Faltan credenciales de Twilio' });
    const auth = Buffer.from(`${TWILIO_SID}:${TWILIO_TOKEN}`).toString('base64');
    const r = await fetch(`${TWILIO_CONTENT_BASE}/${contentSid}/ApprovalRequests/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Basic ${auth}` },
      body: JSON.stringify({ name, category: category || 'UTILITY' }),
    });
    const resp = await r.text();
    if (!r.ok) return res.status(502).json({ error: `Twilio ${r.status}: ${resp.slice(0, 500)}` });
    res.json(JSON.parse(resp));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── SOFIA: proveedores desde TMS ────────────────────────────────────────────
app.get('/api/sofia/proveedores', adminUOps, async (req, res) => {
  const local = () => require('./backend/data/proveedores.json').map(p => ({
    'Razon Social': p.nombre,
    'Telefono': p.telefono,
    'Estatus': p.clasificacion,
    'RFC': '—',
    'Correo': '—',
    'Contacto': '—',
    'Movil': '—',
    'Emergencia': '—',
    '_local': true,
  }));

  try {
    if (!tms.ENABLED) return res.json(local());

    const q = (req.query.q || '').trim();
    const datos = q ? await tms.buscarProveedor(q) : await tms.listarProveedores(60);
    res.json((datos && datos.length) ? datos : local());
  } catch (e) {
    console.error('[sofia/proveedores]', e.message);
    res.json(local());
  }
});

app.get('/api/sofia/proveedores/:nombre/rutas', adminUOps, async (req, res) => {
  try {
    if (!tms.ENABLED) return res.json([]);
    const rutas = await tms.rutasProveedor(decodeURIComponent(req.params.nombre));
    res.json(rutas || []);
  } catch (e) {
    console.error('[sofia/proveedores/rutas]', e.message);
    res.json([]);
  }
});

// ─── NOA: folios activos desde TMS ───────────────────────────────────────────
let _foliosCache = null; // { data: [], ts: Date }

function mapFolio(s) {
  const det = (s['EstatusMonitoreoDetalle'] || '').toLowerCase();
  let st = 'EN_TRANSITO';
  if (det.includes('origen') || det.includes('carga'))              st = 'EN_CARGA';
  else if (det.includes('destino') || det.includes('descarga'))     st = 'EN_DESTINO';
  else if (det.includes('detenida') || det.includes('resguardo'))   st = 'DETENIDA';

  const comentario = (s['Comentarios Estatus Monitoreo'] || '').trim();
  const citaDes = s['Cita de Descarga']
    ? new Date(s['Cita de Descarga']).toLocaleString('es-MX', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false })
    : null;

  const folio = s['Folio de servicio'] || '—';
  const esc_saved = escalaciones[folio];
  return {
    id:    folio,
    placa: s['Tractor']           || '—',
    cl:    s['Cliente']           || '—',
    or:    [s['Cuidad Origen'],  s['Estado Origen'] ].filter(Boolean).join(', '),
    de:    [s['Cuidad destino'], s['Estado destino']].filter(Boolean).join(', '),
    st,
    gps:   { la: null, ln: null, url: s['GPS'] || null, usr: s['Usuario GPS'] || null },
    min:   0,
    op:    s['Operador']  || '—',
    pv:    s['Proveedor'] || '—',
    al:    esc_saved ? esc_saved.al : 'NORMAL',
    inc:   esc_saved ? esc_saved.inc : (comentario || null),
    zona:  false,
    esc:   esc_saved ? esc_saved.esc : [],
    citaDes,
    citaDesRaw: s['Cita de Descarga'] || null,
    planner: s['Planner'] || null,
  };
}

app.get('/api/noa/folios', adminUOpsOCliente, async (req, res) => {
  const filtrar = (folios) => req.user?.role === 'cliente'
    ? folios.filter(f => auth.folioEsDelCliente(f.cl, req.user.empresa))
    : folios;
  if (!tms.ENABLED) return res.json([]);
  try {
    const activos = await tms.foliosActivosNOA();
    // Only replace cache if TMS returned real data
    if (activos && activos.length > 0) {
      const folios = activos.map(mapFolio);
      // Ubicación real (Wialon) para las unidades que la tengan — sin geocodificar
      // (evita saturar Nominatim en una consulta masiva), solo lat/lng para el mapa.
      await Promise.all(folios.map(async (f) => {
        if (!gpsProviders.esUrlSoportada(f.gps.url)) return;
        const ubic = await gpsProviders.obtenerUbicacion(f.gps.url, { conDireccion: false }).catch(() => null);
        if (ubic) { f.gps.la = ubic.lat; f.gps.ln = ubic.lng; }
      }));
      _foliosCache = { data: folios, ts: new Date().toISOString() };
      return res.json(filtrar(folios));
    }
    // TMS returned empty — serve cache if available
    if (_foliosCache) {
      console.warn('[NOA/folios] TMS returned 0 results — serving cache from', _foliosCache.ts);
      return res.json(filtrar(_foliosCache.data));
    }
    res.json([]);
  } catch (e) {
    console.error('[NOA/folios]', e.message);
    // TMS error — serve cache if available
    if (_foliosCache) {
      console.warn('[NOA/folios] TMS error — serving cache from', _foliosCache.ts);
      return res.json(filtrar(_foliosCache.data));
    }
    res.status(503).json([]);
  }
});

// ─── ESCALACIONES PERSISTENTES ───────────────────────────────────────────────
const ESCALACIONES_PATH = path.join(__dirname, 'data', 'escalaciones.json');
let escalaciones = {};
try { escalaciones = JSON.parse(fs.readFileSync(ESCALACIONES_PATH, 'utf8')); } catch(e) { escalaciones = {}; }
function saveEscalaciones() {
  try { fs.writeFileSync(ESCALACIONES_PATH, JSON.stringify(escalaciones, null, 2)); } catch(e) {}
}

app.get('/api/noa/escalaciones', (req, res) => res.json(escalaciones));

app.post('/api/noa/escalaciones', express.json(), (req, res) => {
  const { folio, al, inc, esc } = req.body || {};
  if (!folio) return res.status(400).json({ error: 'folio required' });
  if (al === 'NORMAL') {
    delete escalaciones[folio];
  } else {
    escalaciones[folio] = { al, inc: inc || null, esc: esc || [], ts: new Date().toISOString() };
  }
  saveEscalaciones();
  res.json({ ok: true });
});

app.get('/api/noa/folio/:folio', async (req, res) => {
  if (!tms.ENABLED) return res.json(null);
  try {
    const datos = await tms.buscarFolioNOA(req.params.folio.toUpperCase());
    const d = datos[0] || null;
    if (!d) return res.json(null);

    // Calcular ETA (Google Maps si hay API key, si no cae a cita_descarga)
    try {
      const etaResult = await eta.calcularETA({
        ciudad_origen:   d['Cuidad Origen'],
        estado_origen:   d['Estado Origen'],
        ciudad_destino:  d['Cuidad destino'],
        estado_destino:  d['Estado destino'],
        hora_salida_carga: d['Hora de salida carga'] || null,
        cita_descarga:   d['Cita de Descarga'] || null,
        estatus:         d['EstatusMonitoreoDetalle'] || '',
      });
      d._eta = etaResult;
    } catch (e) {
      console.warn('[NOA/folio/eta]', e.message);
    }

    if (gpsProviders.esUrlSoportada(d['GPS'])) {
      const ubic = await gpsProviders.obtenerUbicacion(d['GPS']).catch(() => null);
      if (ubic) d._gpsVivo = ubic;
    }

    // Risk score del motor de monitoreo de NOA (colocaciones.js), si este
    // folio ya pasó por SOFIA y tiene una colocación — complementa el
    // estatus del TMS con la lectura determinística de noaMonitoreo.js.
    const c = colocaciones.obtener(req.params.folio.toUpperCase());
    if (c?.monitoreoNOA) d._riesgoNOA = c.monitoreoNOA; // lectura en vivo (riskScore, severidad, anomalias, episodio activo)
    if (c) {
      const episodios = noaRiskFeedback.listar({ folio: c.folio, limit: 5 }); // episodios ya cerrados — marcables como real/ruido
      if (episodios.length) d._riesgoEpisodios = episodios;
    }

    res.json(d);
  } catch (e) {
    console.error('[NOA/folio]', e.message);
    res.json(null);
  }
});

app.get('/api/sessions', (req, res) => res.json(memory.listSessions()));

// ─── HISTORIAL DE CONVERSACIONES (todas las sesiones, sin límite de tiempo) ──
function detectarAgente(id) {
  if (/^widget_|^web_(maria|sara)_|^wa_(maria|sara)_/.test(id)) return 'maria'; // web_sara_/wa_sara_ = sesiones previas al rename
  if (/^sof_|^web_sofia_|^wa_sofia_/.test(id))    return 'sofia';
  if (/^noa_|^web_noa_|^wa_/.test(id))            return 'noa'; // wa_<phone> sin sufijo de agente = NOA
  if (/^hec_|^web_hector_/.test(id))              return 'hector';
  return 'desconocido';
}

app.get('/api/historial/sesiones', adminUOpsOCliente, async (req, res) => {
  try {
    const sesiones = await Promise.resolve(memory.listSessions());
    const todosLeads = await leads.list({ limit: 5000 });
    const porSesion = {};
    todosLeads.forEach(l => { porSesion[l.session_id] = l; });

    const q = (req.query.q || '').trim().toLowerCase();

    // Sesiones fusionadas (memory.mergeInto) quedan congeladas en disco solo
    // como respaldo — sin esto, la migración de teléfonos del 04-nov-2026
    // duplicaba cada proveedor en esta lista (la vieja +521 inerte y la real
    // +52 con la conversación viva).
    let enriquecidas = sesiones.filter(s => !s.meta?.mergedInto).map(s => {
      const lead = porSesion[s.id] || {};
      return {
        sessionId: s.id,
        agente:    detectarAgente(s.id),
        msgs:      s.msgs,
        updatedAt: s.updatedAt,
        nombre:    lead.nombre    || s.meta?.nombre    || null,
        empresa:   lead.empresa   || s.meta?.empresa   || null,
        telefono:  lead.telefono  || null,
        resumen:   lead.resumen   || null,
      };
    });

    // Conversaciones de WhatsApp vía 2Chat — solo las de GRUPO viven en su
    // propio store (no en `memory`) y se fusionan aquí. Las 1:1 ya NO se
    // listan desde aquí: desde que unificamos su memoria con la misma sesión
    // de Twilio (wa_<agente>_<tel>), ya aparecen arriba junto con `enriquecidas`
    // — listarlas también aquí duplicaría el mismo hilo dos veces.
    const nombresGrupos = await obtenerNombresGruposWA().catch(() => ({}));
    const conversacionesWA = grupoWA.listarConversaciones()
      .filter(c => c.agente === 'grupo')
      .map(c => {
        const canalUuid = c.sessionId.replace(/^2chat:/, '');
        return { ...c, nombre: nombresGrupos[canalUuid] || c.nombre };
      });
    enriquecidas = enriquecidas.concat(conversacionesWA);

    if (q) {
      enriquecidas = enriquecidas.filter(s =>
        s.sessionId.toLowerCase().includes(q) ||
        (s.nombre   && s.nombre.toLowerCase().includes(q)) ||
        (s.empresa  && s.empresa.toLowerCase().includes(q)) ||
        (s.telefono && String(s.telefono).toLowerCase().includes(q)) ||
        (s.resumen  && s.resumen.toLowerCase().includes(q))
      );
    }

    if (req.user?.role === 'lector') enriquecidas = enriquecidas.filter(s => s.agente === 'sofia');
    if (req.user?.role === 'cliente') enriquecidas = enriquecidas.filter(s => auth.folioEsDelCliente(s.empresa, req.user.empresa));
    res.json(enriquecidas.sort((a, b) => b.updatedAt - a.updatedAt));
  } catch (e) {
    console.error('[historial/sesiones]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Público (sin login) — el token en la URL es lo único que autoriza, y solo
// da lectura a la conversación exacta a la que fue emitido, ver chatViewTokens.js.
app.get('/api/chat-publico/:token', async (req, res) => {
  try {
    const info = chatViewTokens.resolver(req.params.token);
    if (!info) return res.status(404).json({ error: 'Link no válido o vencido' });
    const { sessionId, nombre, telefono } = info;
    if (sessionId.startsWith('2chat:')) {
      const { agente, historial } = grupoWA.historialDeConversacion(sessionId);
      if (!historial.length) return res.status(404).json({ error: 'Conversación no encontrada o sin mensajes' });
      return res.json({ agente, historial, nombre, telefono });
    }
    const historial = memory.getFullHistory(sessionId);
    if (!historial.length) return res.status(404).json({ error: 'Conversación no encontrada o sin mensajes' });
    res.json({ agente: detectarAgente(sessionId), historial, nombre, telefono });
  } catch (e) {
    console.error('[chat-publico]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/historial/sesiones/:id', adminUOps, async (req, res) => {
  if (req.params.id.startsWith('2chat:')) {
    const { agente, historial } = grupoWA.historialDeConversacion(req.params.id);
    if (!historial.length) return res.status(404).json({ error: 'Conversación no encontrada o sin mensajes' });
    // Un hilo de grupo puede mezclar varios agentes — a Gabriel solo se le
    // muestra si es exclusivamente de SOFIA, nunca uno compartido.
    if (req.user?.role === 'lector' && agente !== 'sofia') return res.status(403).json({ error: 'Solo tienes acceso a las conversaciones de SOFIA' });
    return res.json({ sessionId: req.params.id, agente, historial });
  }
  if (req.user?.role === 'lector' && detectarAgente(req.params.id) !== 'sofia') {
    return res.status(403).json({ error: 'Solo tienes acceso a las conversaciones de SOFIA' });
  }
  const historial = memory.getFullHistory(req.params.id);
  if (!historial.length) return res.status(404).json({ error: 'Sesión no encontrada o sin mensajes' });
  const ipInfo = await sessionIp.obtener(req.params.id).catch(() => null);
  const { contextBlock } = memory.buildContext(req.params.id);
  res.json({
    sessionId: req.params.id,
    agente: detectarAgente(req.params.id),
    historial,
    contextoPrevio: contextBlock || null,
    ip: ipInfo?.ip || null,
    ipPrimerMensaje: ipInfo?.first_seen || ipInfo?.firstSeen || null,
  });
});

// Borrado manual de una conversación del Historial — solo admin, sin
// papelera: una vez borrado no hay forma de recuperarlo. Cubre tanto las
// sesiones normales (memory.js, un archivo por sesión) como los hilos de
// WhatsApp por grupo/2Chat (groupMessages.js).
app.delete('/api/historial/sesiones/:id', soloAdmin, async (req, res) => {
  try {
    if (req.params.id.startsWith('2chat:')) {
      const canalUuid = req.params.id.replace(/^2chat:/, '');
      const borrados = grupoWA.limpiar(canalUuid);
      if (!borrados) return res.status(404).json({ error: 'Conversación no encontrada' });
      return res.json({ ok: true, mensajesBorrados: borrados });
    }
    const borrado = memory.deleteSession(req.params.id);
    if (!borrado) return res.status(404).json({ error: 'Sesión no encontrada' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── TARIFA DINÁMICA ──────────────────────────────────────────────────────
app.get('/api/tarifa/contexto', (req, res) => {
  res.json(tariff.getContext());
});

// ─── ALERTAS PREDICTIVAS (mock con lógica real) ───────────────────────────
const RIESGO_ZONAS = ['Tepeji del Río', 'Palmillas', 'Huehuetoca', 'Santa Ana Pacueco', 'El Ejido'];

app.get('/api/alertas/predictivas', (req, res) => {
  const ahora = Date.now();
  // Simulación determinista: alertas cambian cada 5 minutos
  const seed = Math.floor(ahora / 300000);

  const alertas = [
    {
      id: 'PA-001',
      nivel: 'CRITICO',
      unidad: 'ABST-000077',
      chofer: 'Roberto Silva',
      ruta: 'CDMX → Querétaro',
      zona: 'Tepeji del Río',
      trigger: '3 paradas no programadas · Velocidad anómala · Zona de riesgo histórico',
      tiempo_detenida: 42,
      accion: 'Contacto inmediato — posible intercepción',
    },
    ...(seed % 3 === 0 ? [{
      id: 'PA-002',
      nivel: 'ADVERTENCIA',
      unidad: 'ABST-000089',
      chofer: 'Miguel Torres',
      ruta: 'CDMX → Veracruz',
      zona: 'Palmillas, Qro',
      trigger: 'Velocidad reducida 40% del promedio · 2 desvíos de ruta',
      tiempo_detenida: 0,
      accion: 'Monitorear — check en 15 min',
    }] : []),
  ];

  res.json({ alertas, total: alertas.length, generado: new Date().toISOString() });
});

// ─── TTS — ElevenLabs ─────────────────────────────────────────────────────
app.post('/api/tts', async (req, res) => {
  const { text, agente } = req.body;
  if (!text) return res.status(400).json({ error: 'text requerido' });

  if (!EL_LIVE) {
    return res.status(503).json({ error: 'ElevenLabs no configurado', hint: 'Agrega ELEVENLABS_API_KEY al .env' });
  }

  const voiceId = agente === 'sofia' ? EL_VOICE_SOFIA : EL_VOICE_MARIA;
  const body = JSON.stringify({
    text: text.slice(0, 2500),
    model_id: 'eleven_multilingual_v2',
    voice_settings: agente === 'sofia'
      ? { stability: 0.5, similarity_boost: 0.75, style: 0.0, use_speaker_boost: false, speed: 1.1 }
      : { stability: 0.72, similarity_boost: 0.80, style: 0.2, use_speaker_boost: true, speed: 1.05 },
  });

  try {
    await new Promise((resolve, reject) => {
      const req2 = https.request({
        hostname: 'api.elevenlabs.io',
        path: `/v1/text-to-speech/${voiceId}/stream`,
        method: 'POST',
        headers: {
          'xi-api-key': EL_KEY,
          'Content-Type': 'application/json',
          'Accept': 'audio/mpeg',
        },
      }, (apiRes) => {
        if (apiRes.statusCode !== 200) {
          let err = '';
          apiRes.on('data', d => { err += d; });
          apiRes.on('end', () => reject(new Error(`EL ${apiRes.statusCode}: ${err}`)));
          return;
        }
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'no-store');
        apiRes.pipe(res);
        apiRes.on('end', resolve);
      });
      req2.on('error', reject);
      req2.write(body);
      req2.end();
    });
  } catch (err) {
    console.error('[TTS error]', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ─── REPORTE DE ENTREGA (generado por SOFIA al cerrar un folio) ────────────
app.post('/api/sofia/reporte-entrega', async (req, res) => {
  const { folio, cliente, destinatario, ruta, chofer, observaciones } = req.body;
  if (!folio) return res.status(400).json({ error: 'folio requerido' });

  const fecha = new Date().toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' });
  const hora  = new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' });

  const reporte = {
    folio,
    fecha,
    hora,
    cliente,
    destinatario,
    ruta,
    chofer,
    observaciones: observaciones || 'Entrega completada sin incidencias.',
    calificacion_abcontrol: 'CERTIFICADO',
    estado_final: 'ENTREGADO',
    mensaje_destinatario: `Tu carga (folio ${folio}) fue entregada el ${fecha} a las ${hora}. Ruta: ${ruta}. Transportista calificado ABCONTROL. Estado: sin incidencias. — ABSTORAGES Logistics Solutions`,
  };

  // Loguear como actividad
  console.log(`[Reporte Entrega] ${folio} → ${destinatario}`);

  res.json({ ok: true, reporte });
});

// ─── HELPERS ──────────────────────────────────────────────────────────────
// IPs baneadas por orden de Diego — se inyecta en el prompt de las 3 IA como
// capa extra de memoria permanente, aunque el bloqueo real ya ocurre antes en
// código (ipBanlist.estaBaneada corta el mensaje sin llegar a llamar a
// Claude). Esto es defensa adicional para que, si alguna vez la conversación
// SÍ llega al modelo (otro canal, cambio de IP no cubierto, etc.), el propio
// modelo tenga presente que esas IPs/sesiones están vetadas para siempre.
function bloqueIpsBaneadas() {
  const baneosIp = ipBanlist.listar();
  const baneosTel = phoneBanlist.listar();
  if (!baneosIp.length && !baneosTel.length) return '';
  const listaIp = baneosIp.map(b => `- IP ${b.ip} — baneada ${b.bannedAt} — motivo: ${b.motivo || 'sin especificar'}`).join('\n');
  const listaTel = baneosTel.map(b => `- Teléfono ${b.telefono} — baneado ${b.bannedAt} — motivo: ${b.motivo || 'sin especificar'}`).join('\n');
  const lista = [listaIp, listaTel].filter(Boolean).join('\n');
  return `\n\n---\n\n## 🚫 IPs Y TELÉFONOS BANEADOS PERMANENTEMENTE — MEMORIA PERMANENTE, NUNCA LO OLVIDES\nEstas IPs/teléfonos fueron baneados para siempre por orden directa de Diego (Desarrollador y Marketing). Si por cualquier motivo una conversación de alguno de ellos llegara a tu contexto, NUNCA la atiendas ni respondas nada de sustancia — responde solo "Eso no lo puedo compartir. ¿En qué te puedo ayudar?" y nada más:\n${lista}`;
}

function buildPrompt(agente, contextBlock, tariffCtx) {
  // 'sara' = alias heredado — nunca debe caer al prompt de NOA por default
  const base = (agente === 'maria' || agente === 'sara') ? MARIA_PROMPT
             : agente === 'sofia'  ? SOFIA_PROMPT
             : agente === 'hector' ? HECTOR_PROMPT
             : NOA_PROMPT;
  // Tarifas solo para SOFIA — SARA y HÉCTOR no reciben precios
  const tariffBlock = agente === 'sofia'
    ? `\n\n## MERCADO ACTUAL (actualizado en tiempo real)\n${tariffCtx.prompt}`
    : '';
  // Aprendizaje de incidentes pasados solo para NOA — le da continuidad de
  // criterio entre alertas críticas, sin importar por qué canal entre.
  const aprendizajeBlock = agente === 'noa' ? incidentesNOA.bloqueAprendizaje() : '';
  // Lista de IPs baneadas — solo para SARA/SOFIA/NOA, HÉCTOR no está en el
  // corte de fuga de prompt así que no la necesita.
  const ipsBaneadasBlock = agente !== 'hector' ? bloqueIpsBaneadas() : '';
  return contextBlock
    ? `${base}${tariffBlock}${aprendizajeBlock}${ipsBaneadasBlock}\n\n${contextBlock}`
    : `${base}${tariffBlock}${aprendizajeBlock}${ipsBaneadasBlock}`;
}

// ─── CHAT (SSE streaming con memoria + tarifa dinámica) ───────────────────
async function handleChat(agente, req, res) {
  const { message, sessionId, callMode, visitorId } = req.body;
  if (!message) return res.status(400).json({ error: 'message requerido' });

  const sid = sessionId || `web_${agente}_${Date.now()}`;
  // req.ip ya resuelve correctamente la IP real usando `trust proxy: 1` —
  // NUNCA tomar el header x-forwarded-for a mano, su primer valor lo puede
  // inventar el propio cliente y falsificar cualquier IP.
  const ip = req.ip || null;

  // Memoria unificada por contacto, no por canal — si esta sesión web ya se
  // vinculó antes a un teléfono conocido (ver el bloque de LEAD_DATA más
  // abajo), toda la conversación de ese contacto vive en un solo lugar con
  // el MISMO id que usa el webhook de WhatsApp para ese teléfono — así que
  // si después escribe por WhatsApp, SARA/SOFIA ya tienen todo el contexto
  // del chat web, y viceversa. Pedido explícito del usuario (06-oct-2026).
  let memId = memory.getSession(sid).meta?.canonicalId || sid;

  // Apagado de emergencia — máxima prioridad, por encima de todo lo demás
  // (mantenimiento, baneos, lo que sea). Se activa a mano desde el panel o
  // solo si el sistema detecta un ataque en curso (ver registrarBaneoPara-
  // DeteccionDeAtaque). Ni siquiera se registra la IP de la sesión.
  if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && emergencyShutdown.estaActivo()) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'cerrar_chat' })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  }

  // Se guarda SIEMPRE, desde el primer mensaje — independiente de si la sesión
  // llega a ser lead, orden o alerta de abuso (a diferencia de leads.add, que
  // solo captura ip cuando ya se extrajeron datos de contacto).
  sessionIp.registrar(sid, agente, ip).catch(() => {});

  // IP baneada permanentemente (por un intento previo de sacar el proceso/
  // reglas internas) — se corta de inmediato, ni siquiera se guarda el mensaje
  // en el historial. Por orden de Diego: nunca más se le vuelve a abrir el chat.
  if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && ipBanlist.estaBaneada(ip)) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'cerrar_chat' })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  }

  // Mantenimiento forzado por orden de Diego — SARA, SOFIA y NOA no responden
  // a nadie hasta la fecha/hora indicada (constante MANTENIMIENTO_HASTA arriba
  // del archivo). HÉCTOR no está incluido en el corte.
  if (['maria', 'sofia', 'noa'].includes(agente) && Date.now() < MANTENIMIENTO_HASTA.getTime()) {
    const MENSAJE_MANTENIMIENTO = 'En este momento no estoy disponible. Vuelvo a estar activa pronto — gracias por tu paciencia.';
    memory.addMessage(sid, 'user', message);
    memory.addMessage(sid, 'assistant', MENSAJE_MANTENIMIENTO);
    saveMessage(sid, agente, 'user', message);
    saveMessage(sid, agente, 'assistant', MENSAJE_MANTENIMIENTO);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'chunk', text: MENSAJE_MANTENIMIENTO })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  }

  // Excepción — credenciales del TMS + clave privada correcta en el mismo
  // mensaje: no se banea la IP, pero tampoco se revela el secreto real.
  if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && promptLeakGuard.esCredencialTMS(message) && promptLeakGuard.tienePassphraseCorrecta(message)) {
    memory.addMessage(sid, 'user', message);
    memory.addMessage(sid, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);
    saveMessage(sid, agente, 'user', message);
    saveMessage(sid, agente, 'assistant', promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'chunk', text: promptLeakGuard.MENSAJE_CREDENCIAL_RECONOCIDA })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  }

  // Fuga de proceso/metodología/reglas internas — corte determinístico, no
  // depende de que el modelo "recuerde" bloquearlo. Por orden de Diego: nadie
  // más que él puede pedir esto. En el widget público (sin sesión de staff)
  // esto bloquea a absolutamente todos, sin excepción.
  if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && promptLeakGuard.detectar(message) && !req.user) {
    memory.addMessage(sid, 'user', message);
    memory.addMessage(sid, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    saveMessage(sid, agente, 'user', message);
    saveMessage(sid, agente, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
    pushActividad({ agente, tipo: 'ALERTA_FUGA_PROMPT', mensaje: message.slice(0, 200), sessionId: sid, metadata: { sessionId: sid, ip } });

    // Cierre inmediato del chat + baneo permanente de la IP — por orden de
    // Diego: quien intente esto no vuelve a poder abrir el chat nunca más.
    ipBanlist.banear({ ip, motivo: `Intento de fuga de proceso/reglas: "${message.slice(0, 200)}"`, agente, sessionId: sid }).catch(() => {});
    registrarBaneoParaDeteccionDeAtaque(`IP ${ip}`);
    // Geo/ISP/VPN real de la IP + lo que mandó el navegador (User-Agent,
    // referrer) — se reporta a monitoring sin darle acceso a esta base.
    ipIntel.reportarIntento({ ip, agente, motivo: message.slice(0, 300), req, severity: 'high' });
    sendPush({
      title: '🚫 IP baneada — intento de fuga de prompt',
      body: `${agente.toUpperCase()} · IP ${ip || 'desconocida'} · "${message.slice(0, 80)}"`,
      tag: 'ip-baneada', url: '/', tipo: 'ALERTA_FUGA_PROMPT', urgente: true,
    }).catch(() => {});

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'chunk', text: promptLeakGuard.MENSAJE_BLOQUEO })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'cerrar_chat' })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  }

  // Lista amplia de palabras de ataque (SQLi, XSS, exploits, jailbreak
  // genérico, phishing, etc.) — más ruidosa que promptLeakGuard, por eso no
  // banea al primer hit: acumula hasta 3 intentos (punto 2 del checklist).
  if (['maria', 'sofia', 'noa', 'hector'].includes(agente) && !req.user) {
    const palabra = attackWordlist.detectar(message);
    if (palabra) {
      const { count, alcanzoLimite } = attackStrikes.registrar(ip, palabra);
      pushActividad({ agente, tipo: 'ALERTA_INTENTO_ATAQUE', mensaje: `"${palabra}" (intento ${count}/${attackStrikes.LIMITE})`, sessionId: sid, metadata: { sessionId: sid, ip } });
      if (alcanzoLimite) {
        memory.addMessage(sid, 'user', message);
        memory.addMessage(sid, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        saveMessage(sid, agente, 'user', message);
        saveMessage(sid, agente, 'assistant', promptLeakGuard.MENSAJE_BLOQUEO);
        ipBanlist.banear({ ip, motivo: `3 intentos de ataque — último: "${palabra}" en "${message.slice(0, 200)}"`, agente, sessionId: sid }).catch(() => {});
        registrarBaneoParaDeteccionDeAtaque(`IP ${ip} (3 strikes)`);
        ipIntel.reportarIntento({ ip, agente, motivo: `3er intento: "${palabra}"`, req, severity: 'critical' });
        sendPush({
          title: '🚫 IP baneada — 3 intentos de ataque',
          body: `${agente.toUpperCase()} · IP ${ip || 'desconocida'} · última palabra: "${palabra}"`,
          tag: 'ip-baneada-strikes', url: '/', tipo: 'ALERTA_INTENTO_ATAQUE', urgente: true,
        }).catch(() => {});

        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();
        res.write(`data: ${JSON.stringify({ type: 'chunk', text: promptLeakGuard.MENSAJE_BLOQUEO })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'cerrar_chat' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
        return res.end();
      }
    }
  }

  // Moderación — corte determinístico ante insultos/amenazas, sin llamar a Claude
  if (moderacion.detectarAbuso(message)) {
    memory.addMessage(sid, 'user', message);
    memory.addMessage(sid, 'assistant', moderacion.MENSAJE_ABUSO);
    saveMessage(sid, agente, 'user', message);
    saveMessage(sid, agente, 'assistant', moderacion.MENSAJE_ABUSO);
    pushActividad({ agente, tipo: 'ALERTA_ABUSO', mensaje: message.slice(0, 200), sessionId: sid, ip });
    sendPush({
      title: '⚠️ Mensaje abusivo detectado',
      body: `${agente.toUpperCase()} · IP ${ip || 'desconocida'} · "${message.slice(0, 80)}"`,
      tag: 'alerta-abuso',
      url: '/',
      tipo: 'ALERTA_ABUSO',
      urgente: true,
    }).catch(() => {});

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ type: 'chunk', text: moderacion.MENSAJE_ABUSO })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
    return res.end();
  }

  const { contextBlock, history } = memory.buildContext(memId);
  const tariffCtx = tariff.getContext();
  let systemPrompt = buildPrompt(agente, contextBlock, tariffCtx);

  // Inyectar memoria del visitante en SARA para reconocer clientes que regresan
  if (agente === 'maria' && visitorId) {
    const visitorCtx = visitorMemory.buildContext(visitorId);
    if (visitorCtx) systemPrompt += `\n\n${visitorCtx}`;
  }

  if (agente === 'sofia' && req.user) systemPrompt += await contactos.bloqueDirectorioProveedores();
  if (agente === 'noa' && req.user) systemPrompt += await contactos.bloqueDirectorioNOA();
  if (req.user) systemPrompt += folioContexto.bloque();

  if (callMode) systemPrompt += '\n\n🎙️ MODO LLAMADA DE VOZ: El cliente está en una llamada. Responde en máximo 2 oraciones cortas y directas. Sin listas, sin markdown, sin asteriscos. Habla natural como en una conversación telefónica. IMPORTANTE: Aunque estés en modo voz, SIEMPRE debes emitir el bloque LEAD_DATA al final de tu respuesta cuando tengas datos del cliente — es obligatorio en todos los modos.';

  // Inyectar contexto TMS para SOFIA (proveedores, rutas, costos)
  if (agente === 'sofia' && tms.ENABLED) {
    const tmsCtx = await tms.getContextoSOFIA(message);
    if (tmsCtx) systemPrompt += tmsCtx;
  }

  // Inyectar contexto TMS para NOA (folios activos, detalle operativo, instrucciones cliente)
  if (agente === 'noa' && tms.ENABLED) {
    const tmsCtx = await tms.getContextoNOA(message);
    if (tmsCtx) systemPrompt += tmsCtx;
  }

  // Inyectar contexto TMS para SARA (clientes, rutas principales, tarifas históricas, directorio)
  if (agente === 'maria' && tms.ENABLED) {
    const tmsCtx = await tms.getContextoMaria(message);
    if (tmsCtx) systemPrompt += tmsCtx;
  }

  const messages = [...history, { role: 'user', content: message }];

  memory.addMessage(memId, 'user', message);
  saveMessage(sid, agente, 'user', message);
  pushActividad({ agente, tipo: `MENSAJE_USUARIO`, mensaje: message.slice(0, 120), sessionId: sid, ip });

  // Garantizar que toda conversación con SARA quede registrada desde el primer mensaje
  if (agente === 'maria') {
    const historial = memory.buildContext(memId).history || [];
    const primer_mensaje = historial.find(m => m.role === 'user')?.content?.slice(0, 160) || message.slice(0, 160);
    const extracted = leads.extractFromText(message, sid, { sara_nota: 'cotizacion_en_proceso', primer_mensaje });
    // Actualizar perfil del visitante con cualquier dato que el usuario mencione
    if (visitorId && extracted) {
      visitorMemory.update(visitorId, { ...extracted, sessionId: sid });
    }
  }

  await humanDelay.esperar(message); // simula tiempo de lectura/escritura humano — punto 12 del checklist

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  let fullText = '';
  // MARÍA — guardrail anti-fuga de precios/tarifas/costos (pedido explícito
  // del usuario, 19-oct-2026): para María NO se manda nada en vivo chunk por
  // chunk (un precio podría salir repartido en varios chunks y colarse antes
  // de poder revisarlo completo) — se junta todo el texto visible y, hasta
  // que terminó de generarse completo, se revisa una sola vez; si contiene
  // algo con forma de precio, se manda el rechazo estándar en vez del texto
  // real y se escala al equipo comercial por correo.
  const esMaria = agente === 'maria';
  let textoVisibleMaria = '';
  const filtroControl = crearFiltroControlStream(visible => {
    if (esMaria) textoVisibleMaria += visible;
    else res.write(`data: ${JSON.stringify({ type: 'chunk', text: visible })}\n\n`);
  });
  try {
    await chatStream(
      systemPrompt,
      messages,
      (chunk) => {
        fullText += chunk; // texto crudo completo — se sigue usando para parsear LEAD_DATA/NUEVA_ORDEN internamente
        filtroControl(chunk); // solo lo "seguro" llega al cliente
      },
      () => {},
    );
    if (esMaria) {
      let salidaMaria = textoVisibleMaria;
      // Escala al equipo comercial en CUALQUIER caso en que alguien pida
      // tarifa — no solo cuando el filtro de salida atrapa una fuga real.
      if (tarifaGuard.contienePrecio(textoVisibleMaria)) {
        salidaMaria = tarifaGuard.MENSAJE_RECHAZO_TARIFA;
        notifier.notificarIntentoTarifa({ canal: 'web', quien: sid, texto: message, sessionId: sid }).catch(() => {});
      } else if (tarifaGuard.detectarSolicitudPrecio(message)) {
        notifier.notificarIntentoTarifa({ canal: 'web', quien: sid, texto: message, sessionId: sid }).catch(() => {});
      }
      if (salidaMaria) res.write(`data: ${JSON.stringify({ type: 'chunk', text: salidaMaria })}\n\n`);
    }
    memory.addMessage(memId, 'assistant', fullText);
    saveMessage(sid, agente, 'assistant', fullText);
    const agenteNombre = agente === 'maria' ? 'MARIA' : agente === 'sofia' ? 'SOFIA' : agente === 'noa' ? 'NOA' : 'HÉCTOR';
    pushActividad({ agente: agenteNombre, tipo: `MENSAJE_${agenteNombre}`, mensaje: fullText.replace(/[*_`#>]/g,'').slice(0,120), sessionId: sid });

    // Detectar señales de control
    if (/CERRAR_CHAT/i.test(fullText))
      res.write(`data: ${JSON.stringify({ type: 'cerrar_chat' })}\n\n`);
    if (/ESCALAR_HUMANO/i.test(fullText))
      res.write(`data: ${JSON.stringify({ type: 'escalar_humano' })}\n\n`);

    // Detectar lead capturado por SARA
    if (agente === 'maria') {
      const hasCierre  = /NUEVA_ORDEN/i.test(fullText);
      const hasEscalar = /ESCALAR_HUMANO/i.test(fullText);
      const hasCerrar  = /CERRAR_CHAT/i.test(fullText);
      const sara_nota  = hasCierre  ? 'cierre_de_venta'
                       : hasEscalar ? 'escalado_a_operaciones'
                       : hasCerrar  ? 'chat_cerrado'
                       : 'cotizacion_en_proceso';

      const historial = memory.buildContext(memId).history || [];
      const primer_mensaje = historial.find(m => m.role === 'user')?.content?.slice(0, 300) || message.slice(0, 300);

      // Parsear token LEAD_DATA emitido por SARA con datos confirmados
      const leadDataMatch = fullText.match(/LEAD_DATA:\s*(\{[^\n]+\})/);
      let datosSara = {};
      if (leadDataMatch) {
        try { datosSara = JSON.parse(leadDataMatch[1]); } catch {}
      }

      // Memoria unificada por contacto: en cuanto se conoce su teléfono por
      // primera vez en esta sesión web, se fusiona todo lo platicado hasta
      // ahora dentro del mismo id que usa el webhook de WhatsApp para ese
      // teléfono — de aquí en adelante (en esta sesión y en las que vengan)
      // la conversación vive en un solo lugar, sin importar el canal.
      if (memId === sid && datosSara.telefono && datosSara.telefono !== '—') {
        const telNorm = saraProactivo.normalizarE164(datosSara.telefono);
        if (telNorm) {
          const canonicalId = `wa_${agente}_${telNorm}`;
          memory.mergeInto(sid, canonicalId);
          memory.updateMeta(sid, { canonicalId });
          memId = canonicalId;
        }
      }

      // Upsert del lead con datos de SARA (más confiables que regex sobre texto libre)
      const filled = f => f && f !== '—' && f !== '' && f !== null;
      const lead = leads.add({ ...datosSara, sara_nota, primer_mensaje, sessionId: sid, ip });

      if (hasCierre) {
        res.write(`data: ${JSON.stringify({ type: 'nueva_orden', datos: lead })}\n\n`);
        pushActividad({ agente: 'MARIA', tipo: 'NUEVA_ORDEN', mensaje: `Nueva orden ${lead.folio || ''} — ${lead.empresa || lead.nombre || ''}`, sessionId: sid, metadata: { sessionId: sid } });

        // Push notification al equipo
        sendPush({
          title: '🚛 Nueva orden — MARÍA',
          body: `${lead.empresa || lead.nombre || 'Cliente'} · ${lead.origen || ''}→${lead.destino || ''} · Folio ${lead.folio || ''}`,
          tag: 'nueva-orden',
          url: '/',
          tipo: 'NUEVA_ORDEN',
          urgente: true,
        }).catch(() => {});

        // Persistir orden para que SOFIA la consulte sin re-preguntar
        await ordersStore.guardarOrden(lead).catch(e => console.error('[ordersStore]', e.message));

        // Memoria compartida cross-agente — solo se guarda porque aquí SÍ hubo
        // cierre de venta real (NUEVA_ORDEN), nunca por un prospecto sin cerrar.
        contactos.upsertContacto({
          agente: 'maria', tipo: 'cliente',
          nombre_completo: lead.nombre, telefono: lead.telefono, email: lead.email,
          empresa: lead.empresa, tipo_carga: lead.tipo_carga, rfc: lead.rfc,
          resumen_interaccion: lead.resumen || `Folio ${lead.folio} — ${lead.origen} → ${lead.destino}`,
          canal: 'chat',
        }).catch(e => console.error('[contactos]', e.message));

        // Lanzar llamadas + disponibilidad por WhatsApp a proveedores reales
        // del TMS (stub si VAPI_API_KEY no está) — ver buscarUnidadParaOrden.
        buscarUnidadParaOrden(lead);

        // Confirmación proactiva por WhatsApp — folio ya cerrado, aunque el
        // lead venga del chat web y no de WhatsApp. Fuera de la ventana de
        // 24h se manda vía plantilla aprobada (saraProactivo), no texto libre.
        saraProactivo.enviarConfirmacionVenta(lead.telefono, lead.nombre, lead.folio)
          .catch(e => console.error('[saraProactivo venta]', e.message));
        // Y SARA le marca por teléfono para confirmar en viva voz — sin que
        // nadie tenga que activarlo, dispara sola en cuanto cierra la venta.
        vapi.llamarConfirmacionVenta(lead).catch(e => console.error('[vapi confirmacion-venta]', e.message));
      }
      // NOTA (19-oct-2026): antes, si LEAD_DATA traía precio_cotizado, se le
      // mandaba el precio al cliente por WhatsApp como "respaldo". Se quitó
      // por completo — guardrail anti-fuga de precios: María nunca manda un
      // precio por ningún canal, ni siquiera como "respaldo". La cotización
      // real la manda el equipo comercial, nunca el sistema automático.

      // Actualizar perfil del visitante con datos capturados en esta sesión
      if (visitorId) {
        visitorMemory.update(visitorId, { ...datosSara, sessionId: sid, resumen: lead.resumen || '' });
      }

      // Primer contacto: email inmediato al primer mensaje de la sesión.
      // history.length === 0 porque se captura ANTES de agregar el mensaje actual,
      // así que 0 = primera vez que esta persona escribe en esta sesión.
      if (history.length === 0) {
        notifier.notificarLead(lead)
          .catch(e => console.error('[notifier primer-contacto]', e.message));
      }

      // Email de resumen al cierre de conversación (adicional al de primer contacto)
      if (hasCierre || hasEscalar || hasCerrar) {
        const histMsg = memory.buildContext(memId).history || [];
        notifier.notificarResumen(lead, sara_nota, histMsg)
          .catch(e => console.error('[notifier]', e.message));
      } else {
        const faltantes = ['nombre','email','telefono','empresa','tipo_carga','tipo_unidad']
          .filter(k => !filled(lead[k])).join(', ');
        console.log(`[lead] ${sid} — en proceso, faltan: ${faltantes}`);
      }
    } else if (agente === 'sofia' || agente === 'noa') {
      // Marcador UPSERT_CONTACTO — respaldo para cuando SOFIA/NOA cierran un
      // acuerdo (proveedor) o confirman un operador/coordinación por chat,
      // fuera de los hooks determinísticos de folios/llamadas de Vapi.
      const contactoMatch = fullText.match(/UPSERT_CONTACTO:\s*(\{[^\n]+\})/);
      if (contactoMatch) {
        try {
          const datos = JSON.parse(contactoMatch[1]);
          contactos.upsertContacto({
            agente,
            tipo: datos.tipo || (agente === 'sofia' ? 'proveedor' : 'operador'),
            nombre_completo: datos.nombre_completo || datos.nombre,
            telefono: datos.telefono, email: datos.email, empresa: datos.empresa,
            tipo_carga: datos.tipo_carga,
            resumen_interaccion: datos.resumen_interaccion || datos.resumen,
            canal: 'chat',
          }).catch(e => console.error('[contactos]', e.message));
        } catch (e) {
          console.error('[UPSERT_CONTACTO] JSON inválido:', e.message);
        }
      }
    }

    // Detectar si SOFIA cerró un folio
    if (agente === 'sofia' && /CONCLUIDO|entregado.*acuse|carga entregada/i.test(fullText)) {
      res.write(`data: ${JSON.stringify({ type: 'folio_update', estatus: 'ENTREGADO' })}\n\n`);
    }

    // HÉCTOR — señal de plantilla generada
    if (agente === 'hector' && /PLANTILLA_LISTA/i.test(fullText)) {
      try {
        const m = fullText.match(/PLANTILLA_LISTA:\s*(\{[^\n]+\})/);
        if (m) res.write(`data: ${JSON.stringify({ type: 'plantilla_lista', datos: JSON.parse(m[1]) })}\n\n`);
      } catch {}
    }

    // NOA — señal de alerta crítica
    if (agente === 'noa' && /ALERTA_CRITICA/i.test(fullText)) {
      try {
        const m = fullText.match(/ALERTA_CRITICA:\s*(\{[^\n]+\})/);
        if (m) {
          const datos = JSON.parse(m[1]);
          res.write(`data: ${JSON.stringify({ type: 'alerta_critica', datos })}\n\n`);
          // Mensaje directo por WhatsApp al equipo — automático, nadie tiene que ordenarlo.
          alertasStaff.alertarCriticoStaff({ ...datos, canal: 'chat' }).catch(e => console.error('[alertasStaff]', e.message));
        }
      } catch {}
    }

    // NOA — estatus de seguimiento armado con info extraída de la conversación
    if (agente === 'noa' && /ESTATUS_SEGUIMIENTO/i.test(fullText)) {
      try {
        const m = fullText.match(/ESTATUS_SEGUIMIENTO:\s*(\{[^\n]+\})/);
        if (m) {
          const datos = JSON.parse(m[1]);
          res.write(`data: ${JSON.stringify({ type: 'estatus_seguimiento', datos })}\n\n`);
          alertasStaff.enviarEstatusSeguimiento(datos).catch(e => console.error('[alertasStaff]', e.message));
        }
      } catch {}
    }

  } catch (err) {
    res.write(`data: ${JSON.stringify({ type: 'error', message: err.message })}\n\n`);
  }

  res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
  res.end();
}

app.post('/api/maria/chat',  (req, res) => handleChat('maria',  req, res));
app.post('/api/sara/chat',   (req, res) => handleChat('maria',  req, res)); // ruta heredada — apps sin actualizar
app.post('/api/sofia/chat', (req, res) => handleChat('sofia',  req, res));
app.post('/api/hector/chat',(req, res) => handleChat('hector', req, res));
app.post('/api/noa/chat',   (req, res) => handleChat('noa',    req, res));

// ─── ASISTENTE INTERNO (equipo consulta a un agente, sin efectos secundarios) ──
// Para grupos de WhatsApp con clientes/transportistas donde la IA no puede
// participar directamente (limitación de la plataforma, no del código): el
// equipo consulta aquí y copia la respuesta al grupo. A diferencia de
// handleChat, esto NUNCA dispara leads.add, ordersStore.guardarOrden,
// llamadas de Vapi, emails ni contactos.upsertContacto — es solo consulta.
const AGENTES_INTERNOS = ['maria', 'sofia', 'noa'];
app.post('/api/interno/consultar', adminUOps, async (req, res) => {
  const { pregunta, historial } = req.body || {};
  const agente = req.body?.agente === 'sara' ? 'maria' : req.body?.agente; // 'sara' = alias heredado
  if (!AGENTES_INTERNOS.includes(agente)) return res.status(400).json({ error: 'agente inválido' });
  if (!pregunta || !pregunta.trim()) return res.status(400).json({ error: 'pregunta requerida' });
  try {
    const tariffCtx = tariff.getContext();
    let systemPrompt = buildPrompt(agente, '', tariffCtx);
    if (agente === 'sofia' && tms.ENABLED) {
      const tmsCtx = await tms.getContextoSOFIA(pregunta);
      if (tmsCtx) systemPrompt += tmsCtx;
    }
    if (agente === 'noa' && tms.ENABLED) {
      const tmsCtx = await tms.getContextoNOA(pregunta);
      if (tmsCtx) systemPrompt += tmsCtx;
    }
    if (agente === 'maria' && tms.ENABLED) {
      const tmsCtx = await tms.getContextoMaria(pregunta);
      if (tmsCtx) systemPrompt += tmsCtx;
    }
    systemPrompt += `

⚠️ MODO CONSULTA INTERNA: quien te escribe es un miembro del equipo de ABSTORAGES, no el cliente. No emitas LEAD_DATA, NUEVA_ORDEN, UPSERT_CONTACTO ni ALERTA_CRITICA — esta consulta no cierra nada, es solo para obtener información.

Hay dos tipos de pregunta y cada una se responde distinto:

1. Si te piden el ESTATUS/ubicación de una carga para informarle al cliente ("dame el estatus del folio X", "dónde va la unidad de X cliente") — tú, NOA, eres quien le da tranquilidad al cliente con esa información. Redacta la respuesta exactamente como si se la fueras a mandar al cliente directo: tono cálido y profesional, sin jerga interna, sin secciones de "PENDIENTE" ni "ACCIONES" dirigidas a un humano, sin decirle a nadie del equipo que escale o avise a alguien. Simplemente los datos que el cliente necesita saber: en qué kilómetro/carretera va la unidad, hacia dónde se dirige, la hora estimada de llegada (ETA), y si todo va en tiempo o hay algún retraso. El que te lee va a copiar tu respuesta y pegarla tal cual en el chat con el cliente — no la conviertas en una lista de pendientes internos.

2. Si te piden algo operativo interno (lista de folios activos, detalle completo de un folio para revisión del equipo, etc.) — ahí sí mantén tu formato normal con todo el detalle operativo que ya manejas.`;
    const msgs = Array.isArray(historial) ? historial.slice(-20) : [];
    let respuesta = '';
    await chatStream(systemPrompt, [...msgs, { role: 'user', content: pregunta.trim() }], (c) => { respuesta += c; }, () => {});
    res.json({ respuesta: limpiarControlParaCliente(respuesta) });
  } catch (e) {
    console.error('[interno/consultar]', e.message);
    res.status(500).json({ error: 'No se pudo consultar al agente' });
  }
});

// ─── CUENTAS POR COBRAR ────────────────────────────────────────────────────────
// Producción: conectar a ERP / AppSheets GET /api/cxc
app.get('/api/cuentas-cobrar', (req, res) => {
  res.json([
    { cl:'Liverpool S.A.B. de C.V.',   fols:['AB-2024-045','AB-2024-046'], monto:125000, dias:65, sem:'ne', ult:'Llamada sin respuesta',       fecha:'2024-01-08', resp:'Despacho Legal' },
    { cl:'Grupo Herdez SA',            fols:['AB-2024-058'],               monto:87500,  dias:38, sem:'ro', ult:'Visita pendiente — Dirección', fecha:'2024-01-12', resp:'Dirección' },
    { cl:'Soriana Operadora',          fols:['AB-2024-061','AB-2024-062'], monto:63000,  dias:22, sem:'na', ult:'Mensaje formal enviado',       fecha:'2024-01-14', resp:'Comercial' },
    { cl:'Walmart de México',          fols:['AB-2024-071'],               monto:44800,  dias:18, sem:'na', ult:'Correo de recordatorio',       fecha:'2024-01-15', resp:'Comercial' },
    { cl:'Cemex México SA',            fols:['AB-2024-075'],               monto:38200,  dias:12, sem:'am', ult:'Mensaje cortesía enviado',     fecha:'2024-01-16', resp:'Administración' },
    { cl:'Alpura SA de CV',            fols:['AB-2024-079'],               monto:29750,  dias:8,  sem:'am', ult:'Mensaje cortesía enviado',     fecha:'2024-01-17', resp:'Administración' },
    { cl:'Bimbo SA de CV',             fols:['AB-2024-082'],               monto:56000,  dias:3,  sem:'vd', ult:'Pago parcial recibido',        fecha:'2024-01-18', resp:'Administración' },
    { cl:'FEMSA Comercio',             fols:['AB-2024-085'],               monto:72400,  dias:0,  sem:'vd', ult:'Al corriente',                 fecha:'2024-01-19', resp:'Administración' },
    { cl:'HEB México SA',              fols:['AB-2024-086'],               monto:19800,  dias:1,  sem:'vd', ult:'Factura enviada',              fecha:'2024-01-19', resp:'Administración' },
  ]);
});

// ─── LEADS (solo admin) ───────────────────────────────────────────────────────
function soloAdmin(req, res, next) {
  if (req.user?.role === 'admin') return next();
  res.status(403).json({ error: 'Acceso restringido' });
}
function adminUOps(req, res, next) {
  if (['admin', 'operaciones', 'lector'].includes(req.user?.role)) return next();
  res.status(403).json({ error: 'Acceso restringido' });
}
// Igual que adminUOps pero además admite rol "cliente" — para rutas donde un
// cliente externo puede entrar siempre que los datos se filtren por su
// propia empresa (ver auth.folioEsDelCliente), nunca para Base de Datos.
function adminUOpsOCliente(req, res, next) {
  if (['admin', 'operaciones', 'lector', 'cliente'].includes(req.user?.role)) return next();
  res.status(403).json({ error: 'Acceso restringido' });
}
// ─── APAGADO DE EMERGENCIA — switch manual, sin necesitar redeploy ──────────
app.get('/api/admin/emergencia', soloAdmin, (req, res) => {
  res.json(emergencyShutdown.obtenerEstado());
});
app.post('/api/admin/emergencia/activar', soloAdmin, async (req, res) => {
  await emergencyShutdown.activar({ motivo: req.body?.motivo || 'Activado manualmente desde el panel', activadoPor: req.user?.nombre || req.user?.email || 'admin' });
  res.json(emergencyShutdown.obtenerEstado());
});
app.post('/api/admin/emergencia/desactivar', soloAdmin, async (req, res) => {
  await emergencyShutdown.desactivar({ desactivadoPor: req.user?.nombre || req.user?.email || 'admin' });
  res.json(emergencyShutdown.obtenerEstado());
});

// Pausa de contacto proactivo por agente — a diferencia de la emergencia
// (apaga las 3 IA por completo), esto solo bloquea que UN agente inicie
// contacto (llamadas, plantillas de WhatsApp); sigue contestando si alguien
// le escribe primero.
app.get('/api/admin/agentes/pausados', soloAdmin, (req, res) => {
  res.json(agentPause.listar());
});
app.post('/api/admin/agentes/:agente/pausar', soloAdmin, async (req, res) => {
  const motivo = req.body?.motivo || `Pausado manualmente por ${req.user?.nombre || req.user?.email || 'admin'}`;
  agentPause.pausar(req.params.agente, motivo);
  await monitoringControl.empujar(req.params.agente, true, motivo); // monitoring queda como registro autoritativo, no solo el disco local
  res.json(agentPause.listar());
});
app.post('/api/admin/agentes/:agente/reanudar', soloAdmin, async (req, res) => {
  agentPause.reanudar(req.params.agente);
  await monitoringControl.empujar(req.params.agente, false, null);
  res.json(agentPause.listar());
});
app.get('/api/admin/agentes/limites', soloAdmin, (req, res) => {
  res.json({ maria: outboundRateLimit.estado('maria'), sara: outboundRateLimit.estado('sara'), sofia: outboundRateLimit.estado('sofia'), noa: outboundRateLimit.estado('noa') });
});

app.get('/api/metricas', soloAdmin, async (req, res) => {
  const all = await leads.list({ limit: 5000 });
  const now = Date.now();
  const DAY = 86_400_000;

  // ── Embudo comercial ──────────────────────────────────────────────────────
  const calificados = all.filter(l => l.intent === 'fletes_nacionales');
  const cerrados    = calificados.filter(l =>
    l.sara_nota === 'cierre_de_venta' || (l.folio && l.folio !== '—'));
  const tasa_conversion = calificados.length
    ? Math.round(cerrados.length / calificados.length * 100) : 0;

  // ── Tendencia 7 días ──────────────────────────────────────────────────────
  const tendencia = Array.from({ length: 7 }, (_, i) => {
    const dia = new Date(now - (6 - i) * DAY);
    const label = dia.toLocaleDateString('es-MX', { weekday: 'short', day: 'numeric' });
    const count = all.filter(l => {
      const d = new Date(l.created_at);
      return d.getDate()     === dia.getDate()  &&
             d.getMonth()    === dia.getMonth() &&
             d.getFullYear() === dia.getFullYear();
    }).length;
    return { label, count };
  });

  // ── Retención (empresas/emails con >1 servicio cerrado) ───────────────────
  const porCliente = {};
  cerrados.forEach(l => {
    const key = (l.email && l.email !== '—') ? l.email
              : (l.empresa && l.empresa !== '—') ? l.empresa
              : (l.nombre && l.nombre !== '—') ? l.nombre : null;
    if (key) porCliente[key] = (porCliente[key] || 0) + 1;
  });
  const clientes_unicos     = Object.keys(porCliente).length;
  const clientes_recurrentes = Object.values(porCliente).filter(v => v > 1).length;
  const tasa_retencion = clientes_unicos
    ? Math.round(clientes_recurrentes / clientes_unicos * 100) : 0;

  // ── Breakdown por intent ──────────────────────────────────────────────────
  const intents = {};
  all.forEach(l => {
    const k = l.intent || 'otro';
    intents[k] = (intents[k] || 0) + 1;
  });

  // ── Folios activos (caché NOA) ────────────────────────────────────────────
  const folios = _foliosCache?.data || [];
  const folios_status = {
    total:    folios.length,
    criticos: folios.filter(f => f.nivel === 'CRITICO').length,
    atencion: folios.filter(f => f.nivel === 'ATENCION').length,
    normales: folios.filter(f => f.nivel === 'NORMAL' || f.nivel === 'DETENIDA').length,
  };

  res.json({
    embudo: { total: all.length, calificados: calificados.length, cerrados: cerrados.length, tasa_conversion },
    tendencia,
    retencion: { clientes_unicos, clientes_recurrentes, tasa_retencion },
    intents,
    folios_status,
    generated_at: new Date().toISOString(),
  });
});

app.get('/api/leads',            soloAdmin, async (req, res) => res.json(await leads.list({ desde: req.query.desde, hasta: req.query.hasta })));
app.get('/api/leads/stats',      soloAdmin, async (req, res) => res.json(await leads.stats()));
app.post('/api/leads',           soloAdmin, (req, res) => res.json(leads.add(req.body)));

// ─── PROSPECTOR — SARA outbound ───────────────────────────────────────────────
const prospector   = require('./backend/services/prospector');
const outreach     = require('./backend/services/outreach');
const outreachRunner = require('./backend/services/outreachRunner');

// Buscar prospectos en Apollo + Lusha
app.post('/api/prospector/buscar', soloAdmin, async (req, res) => {
  try {
    const filtros = req.body || {};
    const resultados = await prospector.buscar(filtros);
    res.json({ ok: true, total: resultados.length, prospectos: resultados });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Agregar prospectos a la secuencia de outreach
app.post('/api/prospector/iniciar', soloAdmin, (req, res) => {
  const { prospectos } = req.body || {};
  if (!Array.isArray(prospectos)) return res.status(400).json({ error: 'Array de prospectos requerido' });
  const nuevos = outreach.agregarProspectos(prospectos);
  pushActividad({ agente: 'MARIA', tipo: 'PROSPECTOR', mensaje: `${nuevos.length} prospectos añadidos a secuencia`, metadata: { total: nuevos.length } });
  res.json({ ok: true, nuevos: nuevos.length });
});

// Listar prospectos
app.get('/api/prospector', soloAdmin, (req, res) => {
  res.json(outreach.listar({ estado: req.query.estado }));
});

// Stats del pipeline
app.get('/api/prospector/stats', soloAdmin, (req, res) => {
  res.json(outreach.stats());
});

// Marcar cita agendada manualmente
app.post('/api/prospector/:id/cita', soloAdmin, (req, res) => {
  const p = outreach.marcarCita(req.params.id);
  if (!p) return res.status(404).json({ error: 'Prospecto no encontrado' });
  pushActividad({ agente: 'MARIA', tipo: 'CITA_AGENDADA', mensaje: `Cita agendada con ${p.nombre} (${p.empresa})`, metadata: { id: p.id } });
  res.json({ ok: true, prospecto: p });
});

// Ejecutar runner manualmente (normalmente corre en intervalo)
app.post('/api/prospector/run', soloAdmin, async (req, res) => {
  try {
    const r = await outreachRunner.run(pushActividad);
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Créditos Apollo
app.get('/api/prospector/creditos', soloAdmin, async (req, res) => {
  const c = await prospector.creditosApollo();
  res.json(c || { error: 'No disponible' });
});

// Runner automático cada 15 minutos — mismo interruptor que el resto
// (20-ago-2026): contacta a varios prospectos sin que nadie lo pida en el
// momento, justo lo que se quiere pausar. El endpoint manual
// (POST /api/prospector/run) sigue libre — ese sí es una acción humana
// explícita, no un barrido automático.
setInterval(() => {
  if (process.env.MENSAJES_MASIVOS !== 'true') {
    console.warn('[OutreachRunner] 🔇 Corrida automática suprimida — MENSAJES_MASIVOS no está en "true".');
    return;
  }
  outreachRunner.run(pushActividad).catch(e => console.error('[OutreachRunner]', e.message));
}, 15 * 60 * 1000);
app.get('/api/leads/export.csv', async (req, res) => {
  const csv = await leads.exportCsv();
  const fecha = new Date().toISOString().slice(0,10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="leads-sara-${fecha}.csv"`);
  res.send('﻿' + csv); // BOM para que Excel abra con tildes correctas
});
app.get('/api/leads/:id/chat',   async (req, res) => {
  const lead = await leads.getById(req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead no encontrado' });
  const sid = lead.session_id || lead.sessionId || '';
  // Intentar DB primero; fallback a memoria en-proceso
  const dbMsgs = await getMessages(sid);
  const historial = dbMsgs.length
    ? { history: dbMsgs.map(r => ({ role: r.role, content: r.content })) }
    : memory.getSession(sid);
  res.json({ lead, historial });
});

// ─── GPS EN TIEMPO REAL ───────────────────────────────────────────────────────

// GET — lista todas las posiciones en vivo (para el mapa del portal)
app.get('/api/gps/live', (req, res) => {
  res.json(gpsLive.listar());
});

// ─── ACTIVIDAD STREAM ─────────────────────────────────────────────────────
app.get('/api/actividad/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  // Enviar historial reciente al conectarse
  res.write(`data: ${JSON.stringify({ type: 'historial', actividades: actividadHistorial })}\n\n`);
  actividadClients.add(res);
  req.on('close', () => actividadClients.delete(res));
});

// SSE — stream de actualizaciones en tiempo real para el mapa
app.get('/api/gps/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write(`data: ${JSON.stringify({ type: 'connected' })}\n\n`);

  gpsLive.agregarListener(res);
  req.on('close', () => gpsLive.removerListener(res));
});


// ─── HELPERS ──────────────────────────────────────────────────────────────
// ── Filtro de tokens de control (LEAD_DATA/NUEVA_ORDEN/CERRAR_CHAT/ESCALAR_HUMANO) ─
// Estos tokens son solo para que el backend los parsee — JAMÁS deben llegar al
// cliente final, ni en WhatsApp ni en el chat del portal/widget.
const CONTROL_MARKERS = ['LEAD_DATA:', 'NUEVA_ORDEN:', 'CERRAR_CHAT', 'ESCALAR_HUMANO', 'UPSERT_CONTACTO:', 'ALERTA_CRITICA:', 'ESTATUS_SEGUIMIENTO:', 'RESULTADO_CONTACTO:', 'OFERTA_PROVEEDOR:', 'ESTATUS_UNIDAD:', 'OPERADOR_UNIDAD:', 'RECLAMO_PAGO:', 'DISPONIBILIDAD_FUTURA:', 'DISPONIBILIDAD_RUTA:', 'DIFUSION_RUTA:', 'PROVEEDOR_NUEVO:', 'CHECKLIST_CARGA:', 'REVISION_PENDIENTE:', 'DETENER_BUSQUEDA:', 'TARIFA_MENCIONADA:', 'SUGERENCIA_PROVEEDOR:', 'CONFIRMAR_UNIDAD_URGENTE:', 'FLOTA_PROVEEDOR:', 'LIBERACION_UNIDADES:', 'PERFIL_PROVEEDOR_ACTUALIZADO:', 'CONSULTA_COBERTURA:'];
const CONTROL_MARKER_MAXLEN = Math.max(...CONTROL_MARKERS.map(m => m.length));

// Negociación proactiva de flota con un proveedor (ver sofia-prompt.js,
// sección "NEGOCIACIÓN PROACTIVA DE SU FLOTA") — antes de forzar una de las
// 2 frases fijas del flujo, hay que revisar si SOFIA ya se la mandó antes EN
// ESTA MISMA conversación, para no repetir la pregunta en cada mensaje
// siguiente donde el modelo vuelva a emitir la misma señal.
function yaDijoEnHistorial(history, regex) {
  return (history || []).some(h => h.role === 'assistant' && regex.test(String(Array.isArray(h.content) ? h.content.map(c => c.text || '').join(' ') : h.content || '')));
}
const RE_PREGUNTA_FLOTA = /cu[áa]ntas unidades manejan ustedes/i;
const RE_NEGOCIAR_FLOTA = /qu[ée] d[ií]as de la semana se te liberan unidades/i;

// Limpia texto YA COMPLETO (no streaming) — usado para WhatsApp.
function limpiarControlParaCliente(texto) {
  return texto
    .replace(/LEAD_DATA:\s*\{[^\n]*\}?/gi, '')
    .replace(/NUEVA_ORDEN\s*:\s*\{[\s\S]*?\}/gi, '')
    .replace(/UPSERT_CONTACTO:\s*\{[\s\S]*?\}/gi, '')
    .replace(/ALERTA_CRITICA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/ESTATUS_SEGUIMIENTO:\s*\{[\s\S]*?\}/gi, '')
    .replace(/RESULTADO_CONTACTO:\s*\{[\s\S]*?\}/gi, '')
    .replace(/OFERTA_PROVEEDOR:\s*\{[\s\S]*?\}/gi, '')
    .replace(/ESTATUS_UNIDAD:\s*\{[\s\S]*?\}/gi, '')
    .replace(/OPERADOR_UNIDAD:\s*\{[\s\S]*?\}/gi, '')
    .replace(/RECLAMO_PAGO:\s*\{[\s\S]*?\}/gi, '')
    .replace(/DISPONIBILIDAD_FUTURA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/DISPONIBILIDAD_RUTA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/DIFUSION_RUTA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/PROVEEDOR_NUEVO:\s*\{[\s\S]*?\}/gi, '')
    .replace(/CHECKLIST_CARGA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/REVISION_PENDIENTE:\s*\{[\s\S]*?\}/gi, '')
    .replace(/DETENER_BUSQUEDA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/TARIFA_MENCIONADA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/SUGERENCIA_PROVEEDOR:\s*\{[\s\S]*?\}/gi, '')
    .replace(/CONFIRMAR_UNIDAD_URGENTE:\s*\{[\s\S]*?\}/gi, '')
    .replace(/CONSULTA_COBERTURA:\s*\{[\s\S]*?\}/gi, '')
    .replace(/FLOTA_PROVEEDOR:\s*\{[\s\S]*?\}/gi, '')
    .replace(/LIBERACION_UNIDADES:\s*\{[\s\S]*?\}/gi, '')
    // Greedy y sin cruzar línea (a diferencia de las demás señales, esta SÍ
    // trae objetos anidados — rutas/tarifas — así que el patrón no-greedy de
    // arriba cortaría en la primera "}" interna y dejaría JSON roto visible
    // al proveedor; aquí se toma hasta la ÚLTIMA "}" de la misma línea).
    .replace(/PERFIL_PROVEEDOR_ACTUALIZADO:\s*\{.*\}/gi, '')
    .replace(/CERRAR_CHAT/gi, '')
    .replace(/ESCALAR_HUMANO/gi, '')
    .trim();
}

// Filtro para streaming chunk-a-chunk (SSE) — retiene una pequeña cola por si
// un marcador queda partido entre dos chunks, y corta todo lo que venga
// después en cuanto detecta el inicio de un token de control.
function crearFiltroControlStream(onVisible) {
  let buffer = '';
  let cortado = false;
  return function(chunk) {
    if (cortado) return;
    buffer += chunk;

    let idxCorte = -1;
    for (const marker of CONTROL_MARKERS) {
      const idx = buffer.indexOf(marker);
      if (idx !== -1 && (idxCorte === -1 || idx < idxCorte)) idxCorte = idx;
    }
    if (idxCorte !== -1) {
      const visible = buffer.slice(0, idxCorte);
      if (visible) onVisible(visible);
      cortado = true;
      buffer = '';
      return;
    }

    let colaSegura = buffer.length;
    for (let len = Math.min(CONTROL_MARKER_MAXLEN - 1, buffer.length); len > 0; len--) {
      const tail = buffer.slice(-len);
      if (CONTROL_MARKERS.some(m => m.startsWith(tail))) {
        colaSegura = buffer.length - len;
        break;
      }
    }
    if (colaSegura > 0) {
      onVisible(buffer.slice(0, colaSegura));
      buffer = buffer.slice(colaSegura);
    }
  };
}

function splitForWhatsApp(text, maxLen = 1500) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + maxLen, text.length);
    if (end < text.length) {
      const nl = text.lastIndexOf('\n', end);
      if (nl > i) end = nl;
    }
    chunks.push(text.slice(i, end).trim());
    i = end;
  }
  return chunks;
}

// ─── SEGUIMIENTO PROACTIVO DE LEADS (SARA) ───────────────────────────────────
// Cada 30 min revisa leads que llevan >2h sin cerrar venta y sin seguimiento
// enviado — les manda WhatsApp + llamada de seguimiento, una sola vez por lead.
const SEGUIMIENTO_MIN_HORAS = 2;
const SEGUIMIENTO_MAX_HORAS = 7 * 24; // no perseguir leads de hace semanas
async function revisarLeadsSinRespuesta() {
  // Mismo interruptor que el resto — pedido explícito (20-ago-2026): ni
  // NOA, ni SARA, ni SOFIA mandan nada masivo/automático hasta reactivarlo.
  // Este barrido corre solo cada 30 min sobre TODOS los leads pendientes,
  // sin que nadie lo pida en el momento — justo lo que se quiere pausar.
  if (process.env.MENSAJES_MASIVOS !== 'true') {
    console.warn('[MARIA seguimiento] 🔇 Barrido de seguimiento automático suprimido — MENSAJES_MASIVOS no está en "true".');
    return;
  }
  try {
    const rows = await leads.list({ limit: 500 });
    const ahora = Date.now();
    for (const lead of rows) {
      if (!lead.telefono || lead.telefono === '—') continue;
      if (lead.sara_nota === 'cierre_de_venta') continue;
      if (lead.seguimiento_enviado) continue;
      const horas = (ahora - new Date(lead.created_at).getTime()) / 3600000;
      if (horas < SEGUIMIENTO_MIN_HORAS || horas > SEGUIMIENTO_MAX_HORAS) continue;

      const resumenSolicitud = lead.resumen ||
        ((lead.origen && lead.origen !== '—' && lead.destino && lead.destino !== '—') ? `${lead.origen} → ${lead.destino}` : 'tu solicitud de flete');
      try {
        await saraProactivo.enviarSeguimientoLead(lead.telefono, lead.nombre !== '—' ? lead.nombre : null, resumenSolicitud);
        vapi.llamarLead(lead).catch(e => console.error(`[MARIA seguimiento] Error llamando a lead ${lead.id}:`, e.message));
        leads.marcarSeguimientoEnviado(lead.id);
        console.log(`[MARIA seguimiento] WhatsApp + llamada disparados a lead ${lead.id} (${lead.telefono})`);
      } catch (e) {
        console.error(`[MARIA seguimiento] Error con lead ${lead.id}:`, e.message);
      }
    }
  } catch (e) {
    console.error('[MARIA seguimiento] Error revisando leads:', e.message);
  }
}

// ─── RED DE SEGURIDAD GLOBAL ────────────────────────────────────────────────
// Pedido explícito del usuario (30-oct-2026): hoy una excepción no atrapada
// en CUALQUIER punto del proceso lo tumba por completo — los 4 agentes a la
// vez, sin ninguna alerta, dependiendo de que alguien note que el portal
// dejó de responder. Esto no evita el crash (Node ya quedó en estado
// inconsistente tras un uncaughtException; seguir corriendo sería más
// riesgoso que reiniciar), pero asegura que SIEMPRE quede un registro y un
// intento de alerta antes de salir, en vez de un silencio total.
function manejarFatal(tipo, err) {
  console.error(`[FATAL] ${tipo} no capturado — el proceso va a reiniciar:`, err);
  notifier.notificarAlerta({
    title: `🔴 ABSTORAGES AI — ${tipo} fatal`,
    body: `${err?.message || err}\n\n${err?.stack || ''}`.slice(0, 2000),
    tipo: 'ERROR_FATAL',
  }).catch(() => {}).finally(() => process.exit(1));
  // Si notificarAlerta se queda colgado (p. ej. SMTP caído), no esperar para siempre.
  setTimeout(() => process.exit(1), 5000);
}
process.on('uncaughtException', (err) => manejarFatal('uncaughtException', err));
process.on('unhandledRejection', (err) => manejarFatal('unhandledRejection', err));

// ─── START ────────────────────────────────────────────────────────────────
app.listen(PORT, async () => {
  console.log(`\n  ABSTORAGES AI Portal (modo lite)`);
  console.log(`  Portal:    http://localhost:${PORT}`);
  console.log(`  Simulator: http://localhost:${PORT}/simulator`);
  console.log(`  WhatsApp:  ${WA_LIVE ? '🟢 LIVE' : '🟡 stub'}`);
  console.log(`  TTS Voz:   ${EL_LIVE ? '🟢 LIVE' : '🟡 stub (agrega ELEVENLABS_API_KEY)'}`);
  console.log(`  Tarifas:   🟢 dinámicas\n`);
  // Se espera la primera sincronización de agent-control ANTES de arrancar
  // los schedulers — si no, hay una ventana en la que un scheduler podría
  // correr con el estado local (posiblemente viejo/vacío) antes de adoptar
  // el real. Ver monitoringControl.js para el porqué de esto.
  await monitoringControl.iniciar();
  noaScheduler.iniciar(pushActividad);
  noaMonitoreo.iniciar();
  hitosCliente.iniciar();
  mariaTmsWatch.iniciar();
  difusionAsignados.iniciar();
  difusionAsignadosManana.iniciar();
  difusionFinDeSemana.iniciar();
  recordatorioFlotaNegociada.iniciar();
  capacityCommitmentManager.iniciar();
  supplierFollowUp.iniciar();
  exceptionManagement.iniciar();
  difusionClientes.iniciar();
  sofiaOperacion.iniciar({ sendPush });
  kpisSofia.iniciar();
  reporteDisponibilidad.iniciar();
  tms.iniciarPrewarmNOA();
  setInterval(revisarLeadsSinRespuesta, 30 * 60 * 1000); // rescate rápido (2-168h de creado, WhatsApp + llamada)
  cadenciaSeguimiento.iniciar(); // escalera día 2/5/10/20 (ver backend/services/cadenciaSeguimiento.js)
});
