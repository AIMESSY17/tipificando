import "server-only";
import { adminDb } from "@/lib/server";
import { ambienteEnvia, crearEnvio, enviaActivo, faltaParaEtiqueta } from "@/lib/envia";
import { cfgEnvio, estadoPedidoDe } from "@/lib/envio";
import { avisarEnvio } from "@/lib/pagos";

// Une los envíos de Envía con los pedidos en Supabase (columnas de supabase/envios.sql).
// orders.envio_estado: creando | creado | error | revisar | omitido, y después lo que mande el webhook de Envía.
// El detalle (motivo del error, link de seguimiento, ambiente, costo) queda en shipping_detail.envia.

const PAGADOS = ["pagado", "en produccion"];
const SIN_SQL = /column .*(envio_estado|etiqueta_url|envio_carrier).*does not exist|PGRST204|42703/i;

const conDetalle = (o, envia) => ({ ...(o.shipping_detail || {}), envia });

async function leerAjustes(db) {
  const { data, error } = await db.from("settings").select("value").eq("key", "envio_cfg").maybeSingle();
  // sin los ajustes no se sabe el remitente ni si la creación automática está apagada: no se sigue
  if (error) throw new Error(`No se pudieron leer los ajustes de envío: ${error.message}`);
  return cfgEnvio(data?.value);
}

// Anota por qué no se creó, sin pisar una etiqueta que ya exista ni una que se esté creando
async function anotar(db, o, estado, motivo) {
  const { error } = await db.from("orders")
    .update({ envio_estado: estado, shipping_detail: conDetalle(o, { error: motivo, intento_at: new Date().toISOString() }) })
    .eq("id", o.id).is("tracking_number", null).is("envio_estado", null);
  if (error) console.error("Envío (anotar):", error.message);
}

// Crea la etiqueta de un pedido pagado y guarda seguimiento + link de la etiqueta.
//   automático (lo llama el pago aprobado): un solo intento por pedido.
//   manual (botón del panel): reintenta lo que falló; con forzar=true también lo dudoso («revisar»),
//   después de que el dueño miró en Envía que no se haya creado.
// Devuelve { ok, estado, motivo?, tracking?, etiqueta? }
export async function crearEnvioDePedido(orderId, { manual = false, forzar = false, pagoDePrueba = false } = {}) {
  const db = adminDb();
  if (!db) return { ok: false, motivo: "Falta conectar la base de datos." };
  const { data: o, error } = await db.from("orders").select("*").eq("id", orderId).maybeSingle();
  if (error || !o) return { ok: false, motivo: error?.message || "Ese pedido no existe." };
  if (!("envio_estado" in o)) return { ok: false, motivo: "Falta correr supabase/envios.sql en Supabase." };
  if (!o.shipping_detail?.destino) return { ok: false, motivo: "El pedido no tiene datos de envío." };
  if (o.tracking_number) return { ok: false, estado: o.envio_estado, motivo: "Este pedido ya tiene número de seguimiento." };
  if (!PAGADOS.includes(o.status)) return { ok: false, motivo: "El pedido tiene que estar pagado y sin enviar." };

  const cfg = await leerAjustes(db);
  if (!manual && !cfg.auto) return { ok: false, estado: "omitido", motivo: "La creación automática está apagada." };

  let omitir = "";
  if (!enviaActivo()) omitir = "Envía no está conectado (falta ENVIA_TOKEN).";
  // un pago de prueba nunca compra una etiqueta de verdad
  else if (!manual && pagoDePrueba && ambienteEnvia() === "produccion") omitir = "Fue un pago de prueba de Mercado Pago: no se creó una etiqueta real.";
  else omitir = faltaParaEtiqueta(o, cfg);
  if (omitir) {
    if (!manual) await anotar(db, o, "omitido", omitir);
    return { ok: false, estado: "omitido", motivo: omitir };
  }

  const previo = o.envio_estado;
  if (manual) {
    const hace = Date.now() - Date.parse(o.shipping_detail?.envia?.intento_at || 0);
    if (previo === "creando" && hace < 2 * 60_000) return { ok: false, estado: previo, motivo: "Se está creando en este momento. Esperá un par de minutos." };
    if (["creando", "revisar"].includes(previo) && !forzar) {
      return { ok: false, estado: previo, confirmar: true, motivo: "El intento anterior quedó sin respuesta: antes de reintentar, fijate en Envía que la etiqueta no se haya creado." };
    }
  } else if (previo) return { ok: false, estado: previo, motivo: "Este pedido ya tuvo un intento." };

  // Reserva atómica: solo uno de dos intentos simultáneos pasa (Envía no protege contra duplicados)
  const intento = new Date().toISOString();
  let reserva = db.from("orders")
    .update({ envio_estado: "creando", shipping_detail: conDetalle(o, { intento_at: intento }) })
    .eq("id", orderId).is("tracking_number", null).in("status", PAGADOS);
  reserva = previo ? reserva.eq("envio_estado", previo) : reserva.is("envio_estado", null);
  if (previo === "creando") reserva = reserva.eq("shipping_detail->envia->>intento_at", o.shipping_detail?.envia?.intento_at || "");
  const { data: tomado, error: eRes } = await reserva.select("id");
  if (eRes) return { ok: false, motivo: SIN_SQL.test(`${eRes.code} ${eRes.message}`) ? "Falta correr supabase/envios.sql en Supabase." : eRes.message };
  if (!tomado?.length) return { ok: false, motivo: "Otro intento está creando este envío." };

  let r;
  try {
    r = await crearEnvio(o, { cfg });
  } catch (e) {
    const estado = e?.incierto ? "revisar" : "error";
    const motivo = String(e?.message || e).slice(0, 300);
    console.error(`Envío del pedido ${o.number}: ${motivo}`);
    const { error: e2 } = await db.from("orders")
      .update({ envio_estado: estado, shipping_detail: conDetalle(o, { error: motivo, intento_at: intento }) })
      .eq("id", orderId).is("tracking_number", null);
    if (e2) console.error("Envío (guardar error):", e2.message);
    return { ok: false, estado, motivo };
  }

  const patch = {
    tracking_number: r.tracking,
    etiqueta_url: r.etiqueta || null,
    envio_carrier: r.carrier,
    envio_estado: "creado",
    shipping_detail: conDetalle(o, { tracking: r.tracking, trackUrl: r.trackUrl, servicio: r.servicio, shipmentId: r.shipmentId, costo: r.costo, ambiente: r.ambiente, creado_at: new Date().toISOString() }),
  };
  let { error: e3 } = await db.from("orders").update(patch).eq("id", orderId);
  if (e3) ({ error: e3 } = await db.from("orders").update(patch).eq("id", orderId));
  if (e3) {
    // la etiqueta existe en Envía: queda en el log para no perderla
    console.error(`⚠ Etiqueta creada pero NO guardada. Pedido ${o.number}, seguimiento ${r.tracking}, etiqueta ${r.etiqueta}: ${e3.message}`);
    return { ok: false, estado: "revisar", motivo: `La etiqueta se creó (seguimiento ${r.tracking}) pero no se pudo guardar.` };
  }
  return { ok: true, estado: "creado", tracking: r.tracking, etiqueta: r.etiqueta, ambiente: r.ambiente };
}

// Aviso de seguimiento de Envía → pedido. Devuelve { encontrado, estado, avisado }. Tira si falla la base (así Envía reintenta).
export async function aplicarSeguimiento({ trackingNumber, status }) {
  const db = adminDb();
  if (!db) throw new Error("Falta conectar la base de datos");
  const { data: filas, error } = await db.from("orders").select("*").eq("tracking_number", trackingNumber).limit(5);
  if (error) throw new Error(error.message);
  if (!filas?.length) return { encontrado: 0 };

  let avisado = false, estado = null;
  for (const o of filas) {
    // un aviso atrasado no desentrega un paquete
    if (/^delivered$/i.test(o.envio_estado || "") && !/^delivered$/i.test(status)) continue;
    const { error: e1 } = await db.from("orders").update({ envio_estado: status }).eq("id", o.id);
    if (e1) throw new Error(e1.message);

    // el estado del pedido solo avanza: pagado / en producción → enviado → entregado
    const nuevo = estadoPedidoDe(status);
    const desde = nuevo === "enviado" ? PAGADOS : nuevo === "entregado" ? [...PAGADOS, "enviado"] : null;
    if (!desde) continue;
    const { data: cambiado, error: e2 } = await db.from("orders").update({ status: nuevo }).eq("id", o.id).in("status", desde).select("id");
    if (e2) throw new Error(e2.message);
    if (cambiado?.length) estado = nuevo;

    // Cuando el paquete sale, el comprador recibe el mail con el seguimiento (una sola vez)
    if (nuevo === "enviado" && cambiado?.length && o.email && !o.tracking_sent_at) {
      const { data: turno } = await db.from("orders").update({ tracking_sent_at: new Date().toISOString() })
        .eq("id", o.id).is("tracking_sent_at", null).select("id");
      if (turno?.length) {
        const r = await avisarEnvio(o, o.tracking_number).catch((e) => ({ ok: false, motivo: e.message }));
        if (r.ok) avisado = true;
        else {
          console.error("Mail de seguimiento:", r.motivo);
          await db.from("orders").update({ tracking_sent_at: null }).eq("id", o.id);
        }
      }
    }
  }
  return { encontrado: filas.length, estado, avisado };
}
