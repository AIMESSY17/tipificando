import { NextResponse } from "next/server";
import { adminDb, getCatalog, requireAdmin, esSoporte, sitio } from "@/lib/server";
import { cfgEnvio, nombreCorreo, normalizarCp, precioLista, precioFinal, MODALIDADES, PROVINCIAS } from "@/lib/envio";
import { ambienteEnvia, cotizarPaquete, correosDe, enviaActivo, geocodificar, origenEnvio } from "@/lib/envia";

// Panel → Envíos. Solo admins.
//   GET  → cómo está conectado Envía (sin claves) y el origen que se usa cuando el panel no guardó nada.
//   POST → simulador: CP + peso → cotización en vivo; si falla, la tabla de respaldo. Usa los ajustes SIN guardar.
export const dynamic = "force-dynamic";
const err = (error, status = 400) => NextResponse.json({ error }, { status });

export async function GET(req) {
  const yo = await requireAdmin(req);
  if (!yo) return err("No autorizado", 401);
  // sin cache: el panel tiene que ver lo que hay guardado ahora
  const db = adminDb();
  const { data } = db ? await db.from("settings").select("value").eq("key", "envio_cfg").maybeSingle() : { data: null };
  const cfg = cfgEnvio(data?.value);
  const columnas = db ? await db.from("orders").select("envio_estado, etiqueta_url, envio_carrier", { head: true, count: "exact" }) : { error: true };
  const webhook = String(process.env.ENVIA_WEBHOOK_TOKEN || "").trim();
  return NextResponse.json({
    activo: enviaActivo(),
    ambiente: ambienteEnvia(),
    porDefecto: correosDe({}),
    origenBase: origenEnvio({}),
    sql: !columnas.error,
    webhook: Boolean(webhook),
    // la URL con el token solo la ve soporte
    webhookUrl: esSoporte(yo) && sitio() ? `${sitio()}/api/envios/webhook?token=${webhook ? "ENVIA_WEBHOOK_TOKEN" : "…"}` : null,
    soporte: esSoporte(yo),
    guardado: Boolean(cfg.origen.nombre),
  }, { headers: { "Cache-Control": "no-store" } });
}

const entero = (v, min, max) => {
  const n = Math.round(Number(String(v ?? "").replace(",", ".")));
  return n >= min && n <= max ? n : null;
};

export async function POST(req) {
  const yo = await requireAdmin(req);
  if (!yo) return err("No autorizado", 401);
  const body = await req.json().catch(() => ({}));
  const cp = normalizarCp(body.cp);
  if (cp.length !== 4) return err("Poné un código postal de 4 números.");
  const caja = {
    peso_g: entero(body.pesoGramos, 10, 100000),
    alto: entero(body.alto, 1, 200), ancho: entero(body.ancho, 1, 200), largo: entero(body.largo, 1, 200),
  };
  if (!caja.peso_g) return err("Poné el peso del paquete en gramos (entre 10 y 100.000).");
  if (!caja.alto || !caja.ancho || !caja.largo) return err("Revisá las medidas de la caja (en cm).");

  // el CP dice la provincia; si Envía no lo resuelve, se elige a mano
  let zona = PROVINCIAS.includes(body.provincia) ? { provincia: body.provincia, localidad: body.provincia } : null;
  if (!zona) zona = await geocodificar(cp).catch(() => null);
  if (!zona) return NextResponse.json({ error: "No pude reconocer ese código postal. Elegí la provincia y probá de nuevo.", faltaProvincia: true }, { status: 422 });

  const { settings } = await getCatalog();
  // el descuento siempre es el guardado (se edita aparte); el resto puede venir sin guardar desde el panel
  const cfg = cfgEnvio({ ...(body.cfg || settings.envio_cfg), descuento: cfgEnvio(settings.envio_cfg).descuento });
  const respaldo = body.respaldo && typeof body.respaldo === "object" ? body.respaldo : settings.envio_respaldo;

  // sin gratis_desde: el simulador muestra el precio "normal"
  const r = await cotizarPaquete({ caja, destino: { ...zona, cp }, cfg: { ...cfg, gratis_desde: 0 }, respaldo, sinCache: true });

  const opciones = (r.opciones || []).map((o) => ({
    correo: nombreCorreo(o.carrier), modalidad: MODALIDADES[o.tipoEntrega], descripcion: o.descripcion, dias: o.dias,
    precio: Math.round(o.precio), final: precioFinal(o.precio, cfg),
  }));
  const comprador = Object.entries(r.modalidades).map(([m, x]) => ({
    modalidad: MODALIDADES[m], correo: nombreCorreo(x.carrier), ref: x.ref, demora: x.demora,
    lista: r.fuente === "envia" ? precioLista(x.ref, cfg) : x.precio_lista, final: x.precio,
  }));
  const o = origenEnvio(cfg);
  return NextResponse.json({
    fuente: r.fuente, motivo: r.motivo || "", ambiente: ambienteEnvia(), opciones, comprador, descuento: cfg.descuento,
    origen: `${o.localidad}, ${o.provincia} (CP ${o.cp})`, destino: `${zona.localidad}, ${zona.provincia} (CP ${cp})`,
  });
}
