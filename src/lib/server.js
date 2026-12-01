import "server-only";
import crypto from "node:crypto";
import { unstable_cache, revalidateTag } from "next/cache";
import { createClient } from "@supabase/supabase-js";
import { seedProducts, seedSettings, seedEnvios } from "@/data/seed";
import { armarItems, totales, normalizarCodigo, problemaCupon } from "@/lib/precios";
import { cfgEnvio } from "@/lib/envio";
import { cotizarAndreani, destinoParaCotizar } from "@/lib/zipnova";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const service = process.env.SUPABASE_SERVICE_ROLE_KEY;

export const hasSupabase = Boolean(url && service);

// Variables de entorno sin las cuales no se cobra con Mercado Pago. Si falta alguna, la tienda
// sigue andando y se compra con «Copiar pedido» / «DM».
// Las credenciales de Mercado Pago se cargan en el panel (Ajustes → Mercado Pago) y, como
// respaldo, en MP_ACCESS_TOKEN / MP_WEBHOOK_SECRET: ver src/lib/credenciales.js
// (pagosActivos y modoPrueba viven ahí).
export const OBLIGATORIAS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SITE_URL",
];
export const faltantes = () => OBLIGATORIAS.filter((k) => !String(process.env[k] || "").trim());

// Mails de soporte técnico (variable SOPORTE_EMAILS, separados por coma). Esos admins ven los mensajes
// técnicos (Vercel, variables, README…); el resto ve mensajes simples. Sin la variable, todos ven los simples.
export const esSoporte = (email) => {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return false;
  return String(process.env.SOPORTE_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).includes(e);
};

// URL del sitio, sin barra final
export const sitio = () => String(process.env.NEXT_PUBLIC_SITE_URL || "").trim().replace(/\/+$/, "");

// Cliente con permisos de servidor. NUNCA se usa en el navegador.
export function adminDb() {
  if (!hasSupabase) return null;
  return createClient(url, service, { auth: { persistSession: false } });
}

// Andreani es la ÚNICA forma de envío: cualquier otra opción que haya quedado en la base (retiro, a coordinar,
// costo fijo) no se ofrece. Si no hay una fila de Andreani activa, se usa la de por defecto.
const ANDREANI_DEF = seedEnvios.find((e) => e.kind === "andreani");
const soloAndreani = (lista) => {
  const andr = (lista || []).filter((e) => e.kind === "andreani");
  return andr.length ? andr.slice(0, 1) : [ANDREANI_DEF];
};

const seed = () => ({ products: seedProducts, settings: seedSettings, envios: soloAndreani(seedEnvios), source: "seed" });

// Devuelve al stock las reservas vencidas (supabase/stock.sql). Si la base todavía no tiene
// stock.sql, no pasa nada. Devuelve cuántos pedidos liberó.
export async function liberarReservas(db = adminDb()) {
  if (!db) return 0;
  const { data, error } = await db.rpc("liberar_reservas_vencidas");
  if (error) {
    if (!/PGRST202|could not find the function/i.test(`${error.code} ${error.message}`)) console.error("liberar_reservas_vencidas:", error.message);
    return 0;
  }
  return Number(data) || 0;
}

// La tienda se actualiza al instante (catálogo cacheado con el tag "catalogo"). Durante el render
// de una página Next no deja revalidar: ahí se renueva sola a los 60 s.
export function refrescarCatalogo() {
  try {
    revalidateTag("catalogo");
  } catch {}
}

async function leerCatalogo() {
  const db = adminDb();
  if (!db) return seed();
  await liberarReservas(db);
  const [{ data: products, error }, { data: rows }, envRes] = await Promise.all([
    db.from("products").select("*").eq("active", true).order("sort"),
    db.from("settings").select("*"),
    db.from("shipping_options").select("*").eq("active", true).order("sort"),
  ]);
  if (error) {
    console.error("Supabase:", error.message);
    return seed();
  }
  const settings = { ...seedSettings };
  for (const r of rows || []) settings[r.key] = r.value;
  const envios = soloAndreani(envRes.error ? [] : envRes.data);
  return { products, settings, envios, source: "supabase" };
}

// Catálogo cacheado: se renueva solo cada 60 s y al instante cuando el panel guarda (tag "catalogo").
export const getCatalog = unstable_cache(leerCatalogo, ["catalogo-v3"], { revalidate: 60, tags: ["catalogo"] });

// Cotiza un carrito: precios, cupón y envío SIEMPRE calculados acá, en el servidor.
export async function cotizar(body = {}) {
  const { products, settings, envios } = await getCatalog();
  const vac = settings.vacaciones;
  if (vac?.activo) {
    const vuelta = vac.vuelta ? ` hasta el ${new Date(vac.vuelta + "T12:00").toLocaleDateString("es-AR", { day: "numeric", month: "long" })}` : "";
    return { error: `Estamos de vacaciones${vuelta}. Las compras vuelven a abrir pronto.`, status: 403 };
  }
  const { items, error, sinStock } = armarItems(products, body.items);
  if (error) return { error, status: 409, sinStock };
  if (!items.length) return { error: "El carrito está vacío", status: 400 };
  const envio = envios.find((e) => String(e.id) === String(body.shippingId)) || envios[0] || null;

  let cupon = null, cuponError = null;
  const code = normalizarCodigo(body.coupon);
  if (code) {
    const db = adminDb();
    let row = null;
    if (db) {
      const { data } = await db.from("coupons").select("*").eq("code", code).maybeSingle();
      row = data;
    }
    cuponError = problemaCupon(row);
    if (!cuponError) cupon = row;
  }
  const t = totales(items, cupon, envio);
  // Envío por Andreani: cotizado en vivo (Zipnova) con la misma función que usa el checkout
  let auto = null;
  if (envio?.kind === "andreani") {
    auto = await envioAndreani({ items, products, settings, body, subtotal: t.subtotal, descuento: t.discount });
    t.shipping_cost = auto.cobrado;
    t.total = t.subtotal - t.discount + t.shipping_cost;
  }
  return { items, envio, cupon, cuponError, code, auto, ...t };
}

async function envioAndreani({ items, products, settings, body, subtotal, descuento }) {
  const destino = destinoParaCotizar(body.destino);
  if (!destino) return { pendiente: true, modalidades: {}, cobrado: 0, coordinar: false };
  const cfg = cfgEnvio(settings.envio_cfg);
  const r = await cotizarAndreani({ items, products, destino, cfg, respaldo: settings.envio_respaldo, subtotal, gratisSobre: subtotal - descuento });
  const modalidad = body.destino?.modalidad === "sucursal" ? "sucursal" : "domicilio";
  const seleccionada = r.modalidades[modalidad] || null;
  return { ...r, pendiente: false, destino, modalidad, seleccionada, cobrado: seleccionada?.precio || 0, coordinar: r.fuente === "coordinar" };
}

// Verifica que el token del navegador sea de un admin cargado en la tabla admins.
// Usa la clave pública + el token del usuario (RLS), así funciona aunque falte la service role key
// y el panel puede mostrar qué falta.
export async function requireAdmin(req) {
  if (!url || !anon) return null;
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const db = createClient(url, anon, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data } = await db.auth.getUser(token);
  const email = data?.user?.email;
  if (!email) return null;
  const { data: row } = await db.from("admins").select("email").eq("email", email.toLowerCase()).maybeSingle();
  return row ? email : null;
}

// Huella de la IP (no guardamos la IP en sí). La usan el checkout y el webhook.
export function huellaIp(req) {
  // x-real-ip lo fija la plataforma (Vercel); el primer valor de x-forwarded-for lo puede inventar el cliente
  const ip = req.headers.get("x-real-ip") || (req.headers.get("x-forwarded-for") || "").split(",").pop().trim() || "desconocida";
  return crypto.createHash("sha256").update("tipificado:" + ip).digest("hex").slice(0, 32);
}
