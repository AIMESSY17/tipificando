import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { aplicarSeguimiento } from "@/lib/despacho";

// Webhook de seguimiento de Envía (tipo statusUpdateWithEcommerceInfo).
// URL a cargar en Envía: https://TU-SITIO/api/envios/webhook?token=ENVIA_WEBHOOK_TOKEN
// Cuerpo: { carrierName, trackingNumber, status, movementDate, orderData: { shopId, orderIdentifier, orderNumber, orderName } }
// También se aceptan los formatos nuevos de Envía: { type, data: { tracking_number, status } }.
// Este tipo de webhook no viene firmado: la protección es el token de la URL.
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const huella = (s) => crypto.createHash("sha256").update(String(s)).digest();
function tokenValido(req) {
  const esperado = String(process.env.ENVIA_WEBHOOK_TOKEN || "").trim();
  const llegado = new URL(req.url).searchParams.get("token") || "";
  return Boolean(esperado) && crypto.timingSafeEqual(huella(llegado), huella(esperado));
}

export async function POST(req) {
  if (!tokenValido(req)) return NextResponse.json({ error: "token" }, { status: 401 });

  const body = await req.json().catch(() => null);
  const trackingNumber = String(body?.trackingNumber || body?.data?.tracking_number || body?.tracking_number || "").trim();
  const status = String(body?.status || body?.data?.status || "").replace(/\s+/g, " ").trim();
  // con el token bien, se responde 200 aunque no haya nada para hacer (el botón «Probar» manda datos de mentira)
  if (!/^[A-Za-z0-9_-]{4,60}$/.test(trackingNumber) || !status || status.length > 60) {
    return NextResponse.json({ ok: true, ignorado: "sin número de seguimiento o estado" });
  }
  try {
    const r = await aplicarSeguimiento({ trackingNumber, status });
    if (!r.encontrado) console.log(`Webhook de Envía: ningún pedido con el seguimiento ${trackingNumber} (${status})`);
    return NextResponse.json({ ok: true, pedidos: r.encontrado });
  } catch (e) {
    console.error("Webhook de Envía:", e.message);
    return NextResponse.json({ ok: false }, { status: 500 }); // para que Envía reintente
  }
}
