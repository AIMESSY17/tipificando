import "server-only";
import crypto from "node:crypto";
import { unstable_cache } from "next/cache";
import {
  CODIGO_PROVINCIA, MODALIDADES, PROVINCIAS, ORIGEN_DEFECTO, SERVICIO_DEFECTO,
  cfgEnvio, correosActivos, correoValido, nombreCorreo, tipoDeServicio, provinciaDeCodigo, faltanRemitente, telefonoDe,
  normalizarCp, unidadesEnvio, resumenPaquete, referencias, precioLista, conDescuento, demoraTexto,
} from "@/lib/envio";

// =====================================================================
//  Envía.com: cotización, sucursales y creación de envíos (etiqueta + seguimiento).
//  Todo pasa por el servidor; el token vive en ENVIA_TOKEN y nunca llega al navegador.
//  Docs: https://docs.envia.com
//    ENVIA_AMBIENTE=sandbox (por defecto) → api-test.envia.com  (etiquetas de mentira, no cobra)
//    ENVIA_AMBIENTE=produccion            → api.envia.com       (etiquetas reales, descuenta saldo)
//  Cada token sirve SOLO en el ambiente donde se creó.
// =====================================================================

const URLS = {
  sandbox: { ship: "https://api-test.envia.com", queries: "https://queries.test.envia.com" },
  produccion: { ship: "https://api.envia.com", queries: "https://queries.envia.com" },
};
const GEOCODES = "https://geocodes.envia.com"; // público, un solo host
const TIMEOUT_COTIZAR = 6000;
const TIMEOUT_CONSULTA = 5000;
const TIMEOUT_GENERAR = 25000;
const CACHE_SEG = 30 * 60;

const env = (k) => String(process.env[k] || "").trim();

export const ambienteEnvia = () => (/^(produccion|producción|production|prod)$/i.test(env("ENVIA_AMBIENTE")) ? "produccion" : "sandbox");
export const enviaActivo = () => Boolean(env("ENVIA_TOKEN"));
export const correosDe = (cfg) => correosActivos(cfg, { modo: env("ENVIO_MODO"), carriers: env("ENVIO_CARRIERS") });

// Desde dónde sale el paquete. Manda lo que el dueño guardó en el panel; lo que falte sale de ENVIO_ORIGEN_* (Salta, 4400).
export function origenEnvio(cfg) {
  const o = cfg?.origen || {};
  const dato = (k, variable) => String(o[k] || "").trim() || env(variable) || ORIGEN_DEFECTO[k];
  return {
    nombre: String(o.nombre || "").trim(),
    telefono: String(o.telefono || "").trim(),
    email: String(o.email || "").trim(),
    calle: String(o.calle || "").trim(),
    numero: String(o.numero || "").trim(),
    localidad: dato("localidad", "ENVIO_ORIGEN_LOCALIDAD"),
    provincia: dato("provincia", "ENVIO_ORIGEN_PROVINCIA"),
    cp: normalizarCp(dato("cp", "ENVIO_ORIGEN_CP")) || ORIGEN_DEFECTO.cp,
  };
}

// ---------- Errores y pedidos HTTP ----------
// incierto = no sabemos si Envía llegó a hacer lo que le pedimos (se cortó o respondió algo raro).
export class EnviaError extends Error {
  constructor(mensaje, { incierto = false, status = null } = {}) {
    super(mensaje);
    this.name = "EnviaError";
    this.incierto = incierto;
    this.status = status;
  }
}

async function pedir(url, { cuerpo, timeout, conToken = true } = {}) {
  let r, texto;
  try {
    r = await fetch(url, {
      method: cuerpo ? "POST" : "GET",
      headers: {
        ...(cuerpo ? { "Content-Type": "application/json" } : {}),
        ...(conToken ? { Authorization: `Bearer ${env("ENVIA_TOKEN")}` } : {}),
      },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(timeout),
    });
    texto = await r.text();
  } catch (e) {
    const tarde = e?.name === "TimeoutError" || e?.name === "AbortError";
    // la causa real (DNS, TLS, token con caracteres inválidos en el header…) sin mostrar el token
    const causa = String(e?.cause?.code || e?.cause?.message || e?.message || "").replace(env("ENVIA_TOKEN"), "***").slice(0, 160);
    throw new EnviaError(tarde ? "Envía tardó demasiado en responder" : `No se pudo conectar con Envía${causa ? ` (${causa})` : ""}`, { incierto: true });
  }
  let j = null;
  try { j = JSON.parse(texto); } catch {}
  const detalle = String(j?.error?.message || j?.error?.description || j?.message || "").slice(0, 200);
  if (r.status === 401) throw new EnviaError(`Envía rechazó el token (revisá ENVIA_TOKEN y que ENVIA_AMBIENTE sea el del token)`, { status: 401 });
  if (!r.ok) throw new EnviaError(`Envía respondió ${r.status}${detalle ? `: ${detalle}` : ""}`, { status: r.status, incierto: r.status >= 500 });
  // Envía puede responder 200 con { meta: "error", error: { code, description, message } }
  if (j?.meta === "error") throw new EnviaError(`Envía: ${detalle || "error sin detalle"}`, { status: r.status });
  if (j === null) throw new EnviaError("Envía respondió algo que no se pudo leer", { incierto: true });
  return j;
}

// ---------- Direcciones ----------
function direccionOrigen(o) {
  return {
    name: o.nombre || "tipificado",
    company: "tipificado",
    phone: telefonoDe(o.telefono) || "0000000000",
    ...(o.email ? { email: o.email } : {}),
    street: o.calle || "S/N",
    number: o.numero || "0",
    district: o.localidad,
    city: o.localidad,
    state: CODIGO_PROVINCIA[o.provincia] || "SA",
    country: "AR",
    postalCode: o.cp,
  };
}

const paquete = ({ pesoGramos, alto, ancho, largo, declarado }) => ({
  type: "box",
  content: "Cerámica artesanal",
  amount: 1,
  declaredValue: Math.max(0, Math.round(Number(declarado) || 0)),
  lengthUnit: "CM",
  weightUnit: "KG",
  weight: Math.max(0.01, Math.round(Number(pesoGramos)) / 1000),
  dimensions: {
    length: Math.max(1, Math.ceil(Number(largo))),
    width: Math.max(1, Math.ceil(Number(ancho))),
    height: Math.max(1, Math.ceil(Number(alto))),
  },
});

// "2-7 días" → { min: 2, max: 7 }
function plazo(o) {
  const n = String(o?.deliveryEstimate || "").match(/\d+/g)?.map(Number) || [];
  if (n.length) return { min: n[0], max: n[n.length - 1] };
  const d = Number(o?.deliveryDate?.dateDifference);
  return d > 0 && o?.deliveryDate?.timeUnit !== "hours" ? { min: d, max: d } : { min: null, max: null };
}

// ---------- CP → provincia y localidad ----------
export async function geocodificar(cp) {
  const c = normalizarCp(cp);
  if (c.length !== 4) return null;
  const j = await pedir(`${GEOCODES}/zipcode/AR/${c}`, { timeout: TIMEOUT_CONSULTA, conToken: false });
  const x = Array.isArray(j) ? j[0] : null;
  const provincia = provinciaDeCodigo(x?.state?.code?.["2digit"]);
  return provincia ? { provincia, localidad: String(x.locality || x.regions?.region_2 || provincia) } : null;
}

// ---------- Cotizar ----------
// POST /ship/rate/ (un pedido por correo: Envía exige shipment.carrier).
// Devuelve [{ carrier, servicio, tipoEntrega, precio, dias, min, max, descripcion }], de más barato a más caro,
// solo de los correos que permite el modo (ENVIO_MODO / panel). Tira EnviaError si ningún correo respondió.
export async function cotizar({ cpDestino, pesoGramos, alto, ancho, largo, tipoEntrega, provincia, localidad, declarado = 0, cfg: crudo } = {}) {
  if (!enviaActivo()) throw new EnviaError("Falta ENVIA_TOKEN");
  const cfg = cfgEnvio(crudo);
  const cp = normalizarCp(cpDestino);
  if (cp.length !== 4) throw new EnviaError("El código postal de destino tiene que tener 4 números");
  if (!(pesoGramos > 0 && alto > 0 && ancho > 0 && largo > 0)) throw new EnviaError("Faltan el peso o las medidas del paquete");
  const zona = provincia && localidad ? { provincia, localidad } : await geocodificar(cp);
  if (!zona) throw new EnviaError(`No se reconoce el código postal ${cp}`);

  const cuerpo = {
    origin: direccionOrigen(origenEnvio(cfg)),
    // al cotizar todavía no hay datos del comprador: van de relleno, lo que define el precio es CP, provincia y paquete
    destination: {
      name: "Cliente", phone: "0000000000", street: "S/N", number: "0", district: zona.localidad,
      city: zona.localidad, state: CODIGO_PROVINCIA[zona.provincia], country: "AR", postalCode: cp,
    },
    packages: [paquete({ pesoGramos, alto, ancho, largo, declarado })],
    settings: { currency: "ARS" },
  };
  const { correos } = correosDe(cfg);
  const respuestas = await Promise.allSettled(correos.map((carrier) =>
    pedir(`${URLS[ambienteEnvia()].ship}/ship/rate/`, { cuerpo: { ...cuerpo, shipment: { type: 1, carrier } }, timeout: TIMEOUT_COTIZAR })));

  const opciones = [];
  for (const [i, r] of respuestas.entries()) {
    if (r.status !== "fulfilled" || !Array.isArray(r.value?.data)) continue;
    for (const o of r.value.data) {
      const precio = Number(String(o?.totalPrice ?? "").replace(/,/g, ""));
      const carrier = correoValido(o?.carrier || correos[i]);
      // se descarta lo que no venga en pesos (no se cobra otra moneda como si fueran pesos) y lo de otros correos
      if (!(precio > 0) || (o.currency && o.currency !== "ARS") || carrier !== correos[i] || !o.service) continue;
      const { min, max } = plazo(o);
      opciones.push({
        carrier, servicio: String(o.service), tipoEntrega: tipoDeServicio(o.service, o.dropOffDescription),
        precio, dias: demoraTexto(min, max), min, max, descripcion: String(o.serviceDescription || "").slice(0, 80),
      });
    }
  }
  if (!opciones.length) {
    const falla = respuestas.find((r) => r.status === "rejected");
    if (falla) throw falla.reason;
  }
  return opciones.filter((o) => !tipoEntrega || o.tipoEntrega === tipoEntrega).sort((a, b) => a.precio - b.precio);
}

// Cache de 30 min por paquete + destino + origen + correos + ambiente. Si falla, se TIRA el error (así no se guarda el fallo).
function cotizarConCache(args) {
  const cfg = cfgEnvio(args.cfg);
  const clave = crypto.createHash("sha1")
    .update(JSON.stringify([{ ...args, cfg: undefined }, origenEnvio(cfg), correosDe(cfg).correos, ambienteEnvia()]))
    .digest("hex");
  return unstable_cache(async () => {
    const r = await cotizar(args);
    if (!r.length) throw new EnviaError("Envía no devolvió opciones para ese destino");
    return r;
  }, ["envia-rate-v1", clave], { revalidate: CACHE_SEG })();
}

// ---------- Sucursales ----------
// GET /branches/{correo}/AR (type=2: sucursales donde se puede retirar). Es una consulta pública.
export async function pedirSucursales(carrier, cp) {
  const c = normalizarCp(cp);
  if (!correoValido(carrier) || c.length !== 4) return [];
  const j = await pedir(`${URLS[ambienteEnvia()].queries}/branches/${correoValido(carrier)}/AR?zipcode=${c}&type=2&limitBranches=12`, { timeout: TIMEOUT_CONSULTA, conToken: false });
  const lista = Array.isArray(j) ? j : Array.isArray(j?.data) ? j.data : [];
  return lista.filter((b) => b?.branch_code && b?.address).map((b) => ({
    codigo: String(b.branch_code),
    nombre: String(b.reference || `Sucursal ${b.branch_code}`),
    calle: String(b.address.street || ""),
    numero: String(b.address.number || ""),
    localidad: String(b.address.city || b.address.locality || ""),
    provincia: String(b.address.state || ""), // código de Envía
    cp: String(b.address.postalCode || ""),
    km: Number.isFinite(b.distance) ? Math.round(b.distance) : null,
  }));
}
export const sucursales = (carrier, cp) =>
  unstable_cache(async () => {
    const r = await pedirSucursales(carrier, cp);
    if (!r.length) throw new EnviaError("Sin sucursales");
    return r;
  }, ["envia-sucursales-v1", ambienteEnvia(), String(carrier), normalizarCp(cp)], { revalidate: 24 * 60 * 60 })();

// ---------- Datos que vienen del comprador ----------
const limpio = (s, max) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// Lo mínimo para cotizar: provincia, localidad y CP. null si falta algo.
export function destinoParaCotizar(d) {
  if (!d || typeof d !== "object") return null;
  const provincia = PROVINCIAS.find((p) => p === d.provincia);
  const localidad = limpio(d.localidad, 60);
  const cp = normalizarCp(d.cp);
  if (!provincia || localidad.length < 2 || cp.length !== 4) return null;
  return { provincia, localidad, cp };
}

// Todo lo que hace falta para despachar. Devuelve { destino } o { error }.
export function validarEntrega(d, contacto = "") {
  const base = destinoParaCotizar(d);
  if (!base) return { error: "Completá provincia, localidad y código postal del envío." };
  const modalidad = d.modalidad === "sucursal" ? "sucursal" : d.modalidad === "domicilio" ? "domicilio" : null;
  if (!modalidad) return { error: "Elegí si lo querés a domicilio o a una sucursal." };
  const telefono = telefonoDe(d.telefono) || telefonoDe(contacto);
  if (!telefono) return { error: "Dejanos un teléfono (con código de área): el correo lo pide para entregarte el paquete." };
  const destino = { ...base, modalidad, telefono };
  if (modalidad === "domicilio") {
    destino.calle = limpio(d.calle, 80);
    destino.numero = limpio(d.numero, 12);
    destino.piso = limpio(d.piso, 30);
    if (!destino.calle || !destino.numero) return { error: "Poné la calle y el número de tu domicilio." };
  } else {
    destino.sucursal = limpio(d.sucursal, 120);
    destino.sucursal_codigo = limpio(d.sucursal_codigo, 20);
    if (!destino.sucursal_codigo && destino.sucursal.length < 3) return { error: "Elegí a qué sucursal te lo mandamos." };
  }
  return { destino };
}

// El código de sucursal del navegador no se da por bueno: se busca en la lista de Envía y se guardan los datos
// oficiales. Si no se puede verificar, queda el texto y la etiqueta se carga a mano.
export async function confirmarSucursal(destino, carrier) {
  const { sucursal_codigo, ...resto } = destino;
  if (!sucursal_codigo) return resto;
  const lista = await sucursales(carrier, destino.cp).catch(() => []);
  const s = lista.find((x) => x.codigo === sucursal_codigo);
  if (!s) return resto.sucursal ? resto : { ...resto, sucursal: `Sucursal ${sucursal_codigo}` };
  return {
    ...resto,
    sucursal: `${s.nombre} — ${[s.calle, s.numero].filter(Boolean).join(" ")}, ${s.localidad}`.slice(0, 160),
    sucursal_codigo: s.codigo,
    sucursal_dir: { calle: s.calle, numero: s.numero, localidad: s.localidad, provincia: s.provincia, cp: s.cp },
  };
}

// ---------- Cotización completa (checkout y simulador) ----------
// items: [{ id, name, qty }] · products: del catálogo (con peso y medidas) · destino: { provincia, localidad, cp }
// cfg: ajustes de envío (cfgEnvio) · respaldo: tabla por provincia · subtotal: de las piezas · gratisSobre: monto después del cupón
export async function cotizarEnvio({ items, products, destino, cfg, respaldo, subtotal, gratisSobre }) {
  const { unidades, faltan } = unidadesEnvio(items, products);
  const caja = unidades.length ? resumenPaquete(unidades) : null;
  return cotizarPaquete({
    caja, destino, cfg, respaldo, declarado: Math.round(subtotal), gratisSobre,
    motivoPrevio: faltan.length ? `Faltan peso o medidas en: ${faltan.join(", ")}` : "",
  });
}

// Devuelve { fuente: "envia" | "respaldo" | "coordinar", modalidades: { domicilio, sucursal }, paquete, motivo }
//   modalidades[x] = { precio, precio_lista, ref, carrier, servicio, min, max, demora }  (ref es privado: nunca va al navegador)
//   precio = lo que paga el comprador (con el descuento del dueño); precio_lista = sin descuento (se muestra tachado)
export async function cotizarPaquete({ caja, destino, cfg, respaldo, declarado = 0, gratisSobre = 0, motivoPrevio = "", sinCache = false }) {
  const gratis = cfg.gratis_desde > 0 && gratisSobre >= cfg.gratis_desde;
  const poner = (m) => (gratis ? { ...m, precio_normal: m.precio, precio: 0 } : m);
  let motivo = motivoPrevio;

  if (!motivo && !enviaActivo()) motivo = "Falta ENVIA_TOKEN: Envía no está conectado";
  else if (!motivo) {
    try {
      const args = {
        cpDestino: destino.cp, provincia: destino.provincia, localidad: destino.localidad,
        pesoGramos: caja.peso_g, alto: caja.alto, ancho: caja.ancho, largo: caja.largo, declarado, cfg,
      };
      const opciones = sinCache ? await cotizar(args) : await cotizarConCache(args);
      const modalidades = {};
      for (const [mod, r] of Object.entries(referencias(opciones))) {
        const lista = precioLista(r.ref, cfg);
        modalidades[mod] = poner({ precio: conDescuento(lista, cfg), precio_lista: lista, ref: r.ref, carrier: r.carrier, servicio: r.servicio, min: r.min, max: r.max, demora: demoraTexto(r.min, r.max) });
      }
      if (Object.keys(modalidades).length) return { fuente: "envia", modalidades, paquete: caja, opciones, gratis, descuento: cfg.descuento };
      motivo = "Envía no devolvió opciones para ese destino";
    } catch (e) {
      motivo = `Falló la cotización en vivo. ${String(e?.message || e)}`;
      console.error("Cotización de envío:", motivo);
    }
  }

  // Envía no sirvió: tabla de respaldo por provincia (precios de lista, sin factor ni margen; el descuento sí se aplica)
  const fila = respaldo?.[destino.provincia] || {};
  const { correos } = correosDe(cfg);
  const carrier = correos.includes("andreani") ? "andreani" : correos[0];
  const modalidades = {};
  for (const mod of Object.keys(MODALIDADES)) {
    const p = Math.round(Number(fila[mod]));
    if (p > 0) modalidades[mod] = poner({ precio: conDescuento(p, cfg), precio_lista: p, ref: p, carrier, servicio: SERVICIO_DEFECTO[carrier]?.[mod] || null, min: null, max: null, demora: "" });
  }
  if (Object.keys(modalidades).length) return { fuente: "respaldo", modalidades, paquete: caja, motivo, gratis, descuento: cfg.descuento };
  return { fuente: "coordinar", modalidades: {}, paquete: caja, motivo, gratis, descuento: 0 };
}

// Lo que ve el navegador: precio, precio de lista (si hay descuento), demora y qué correo lo lleva
export function publicoModalidades(modalidades) {
  return Object.fromEntries(Object.entries(modalidades).map(([k, m]) => {
    const antes = m.precio_lista ?? m.precio_normal;
    return [k, { precio: m.precio, ...(antes > m.precio ? { antes } : {}), demora: m.demora || "", correo: m.carrier || "andreani" }];
  }));
}

// ---------- Crear el envío (etiqueta + seguimiento) ----------
// Qué le falta a un pedido para poder generar la etiqueta ("" = nada)
export function faltaParaEtiqueta(pedido, cfg) {
  const d = pedido?.shipping_detail;
  const dest = d?.destino;
  if (!dest) return "El pedido no tiene datos de envío.";
  if (d.coordinar) return "El envío quedó «a coordinar» (no se le cobró al comprador).";
  const remitente = faltanRemitente(origenEnvio(cfg));
  if (remitente.length) return `Completá en Envíos → Remitente: ${remitente.join(", ")}.`;
  if (!d.peso_g || !d.medidas) return "Al pedido le faltan el peso o las medidas del paquete.";
  if (!telefonoDe(dest.telefono) && !telefonoDe(pedido.contact)) return "El pedido no tiene un teléfono del destinatario.";
  if (dest.modalidad === "sucursal" && !(dest.sucursal_codigo && dest.sucursal_dir)) return "La sucursal quedó escrita a mano (sin código): cargá este envío desde Envía.";
  return "";
}

// POST /ship/generate/ → { tracking, etiqueta, trackUrl, carrier, servicio, shipmentId, costo, ambiente }
// ⚠ En producción cada llamada que sale bien genera una etiqueta REAL y descuenta saldo. Envía no documenta
// protección contra duplicados: quien la llama (lib/despacho.js) reserva el pedido antes.
export async function crearEnvio(pedido, { cfg: crudo } = {}) {
  if (!enviaActivo()) throw new EnviaError("Falta ENVIA_TOKEN");
  const cfg = cfgEnvio(crudo);
  const falta = faltaParaEtiqueta(pedido, cfg);
  if (falta) throw new EnviaError(falta);

  const d = pedido.shipping_detail;
  const dest = d.destino;
  const modalidad = dest.modalidad === "sucursal" ? "sucursal" : "domicilio";
  const carrier = correoValido(d.carrier) || "andreani";
  const servicio = d.servicio || SERVICIO_DEFECTO[carrier]?.[modalidad];
  if (!servicio) throw new EnviaError(`${nombreCorreo(carrier)} no tiene entrega ${MODALIDADES[modalidad].toLowerCase()}`);

  const aSucursal = modalidad === "sucursal";
  const dir = aSucursal ? dest.sucursal_dir : dest;
  const localidad = dir.localidad || dest.localidad;
  const destination = {
    name: String(pedido.customer_name || "").slice(0, 60),
    phone: telefonoDe(dest.telefono) || telefonoDe(pedido.contact),
    ...(pedido.email ? { email: pedido.email } : {}),
    street: dir.calle || "S/N",
    number: dir.numero || "S/N",
    district: localidad,
    city: localidad,
    state: aSucursal ? dir.provincia : CODIGO_PROVINCIA[dest.provincia],
    country: "AR",
    postalCode: normalizarCp(dir.cp) || dest.cp,
    ...(dest.piso && !aSucursal ? { reference: `Piso/depto ${dest.piso}` } : {}),
    ...(aSucursal ? { branchCode: dest.sucursal_codigo } : {}),
  };
  const numero = `#${String(pedido.number || "").padStart(4, "0")}`;

  const j = await pedir(`${URLS[ambienteEnvia()].ship}/ship/generate/`, {
    timeout: TIMEOUT_GENERAR,
    cuerpo: {
      origin: direccionOrigen(origenEnvio(cfg)),
      destination,
      packages: [paquete({ pesoGramos: d.peso_g, alto: d.medidas.alto, ancho: d.medidas.ancho, largo: d.medidas.largo, declarado: pedido.subtotal ?? pedido.total })],
      shipment: { type: 1, carrier, service: servicio, orderReference: numero },
      settings: { printFormat: "PDF", printSize: "PAPER_4X6", currency: "ARS", comments: `tipificado ${numero} · frágil` },
    },
  });
  const x = Array.isArray(j?.data) ? j.data[0] : null;
  if (!x?.trackingNumber) throw new EnviaError("Envía respondió sin número de seguimiento", { incierto: true });
  return {
    tracking: String(x.trackingNumber),
    etiqueta: /^https:\/\//i.test(x.label || "") ? x.label : "",
    trackUrl: /^https:\/\//i.test(x.trackUrl || "") ? x.trackUrl : "",
    carrier, servicio,
    shipmentId: x.shipmentId ?? null,
    costo: Number(x.totalPrice) || null,
    ambiente: ambienteEnvia(),
  };
}

