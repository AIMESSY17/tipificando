// Envíos cotizados con Envía.com (por defecto, solo Andreani): lógica PURA y compartida (sin claves, sin red).
// El servidor la usa para cobrar; el panel la usa para el simulador y los avisos.

export const PROVINCIAS = [
  "Buenos Aires", "CABA", "Catamarca", "Chaco", "Chubut", "Córdoba", "Corrientes", "Entre Ríos", "Formosa", "Jujuy",
  "La Pampa", "La Rioja", "Mendoza", "Misiones", "Neuquén", "Río Negro", "Salta", "San Juan", "San Luis", "Santa Cruz",
  "Santa Fe", "Santiago del Estero", "Tierra del Fuego", "Tucumán",
];

export const MODALIDADES = { domicilio: "A domicilio", sucursal: "A sucursal" };
export const tituloModalidad = (m, correo) => (m === "sucursal" && correo ? `A sucursal ${correo}` : MODALIDADES[m]);

// Código de provincia que pide Envía (queries.envia.com/state?country_code=AR). CABA es "DF".
export const CODIGO_PROVINCIA = {
  "Buenos Aires": "BA", CABA: "DF", Catamarca: "CT", Chaco: "CC", Chubut: "CH", "Córdoba": "CB", Corrientes: "CN",
  "Entre Ríos": "ER", Formosa: "FM", Jujuy: "JY", "La Pampa": "LP", "La Rioja": "LR", Mendoza: "MZ", Misiones: "MN",
  "Neuquén": "NQ", "Río Negro": "RN", Salta: "SA", "San Juan": "SJ", "San Luis": "SL", "Santa Cruz": "SC", "Santa Fe": "SF",
  "Santiago del Estero": "SE", "Tierra del Fuego": "TF", "Tucumán": "TM",
};
export const provinciaDeCodigo = (c) => Object.keys(CODIGO_PROVINCIA).find((p) => CODIGO_PROVINCIA[p] === String(c || "").toUpperCase()) || "";

// ---- Correos ----
// Identificadores de Envía para Argentina (queries.envia.com/service?country_code=AR). Quedan afuera los
// internacionales y los de entrega en el día dentro de una sola ciudad.
export const CORREOS = { andreani: "Andreani", correoArgentino: "Correo Argentino", oca: "OCA", dpd: "DPD", urbano: "Urbano" };
export const nombreCorreo = (c) => CORREOS[c] || String(c || "");
export const correoValido = (c) => Object.keys(CORREOS).find((k) => k.toLowerCase() === String(c || "").trim().toLowerCase()) || null;

export const MODOS = { andreani: "Solo Andreani", mas_barato: "El más barato", lista: "Elegir correos" };
const listaCorreos = (v) => [...new Set((Array.isArray(v) ? v : String(v || "").split(",")).map(correoValido).filter(Boolean))];

// Qué correos se cotizan. Manda lo guardado en el panel; si no hay nada, ENVIO_MODO / ENVIO_CARRIERS.
export function correosActivos(cfg, env = {}) {
  const pedido = cfg?.modo || String(env.modo || "").trim().toLowerCase();
  const modo = MODOS[pedido] ? pedido : "andreani";
  if (modo === "mas_barato") return { modo, correos: Object.keys(CORREOS) };
  if (modo === "lista") {
    const l = cfg?.carriers?.length ? cfg.carriers : listaCorreos(env.carriers);
    return { modo, correos: l.length ? l : ["andreani"] };
  }
  return { modo, correos: ["andreani"] };
}
export const soloAndreani = (correos) => correos.length === 1 && correos[0] === "andreani";

// Servicio de Envía → "domicilio" | "sucursal"
export function tipoDeServicio(servicio, descripcionEntrega = "") {
  const d = String(descripcionEntrega || "");
  if (/-\s*(branch|sucursal)\s*$/i.test(d)) return "sucursal";
  if (/-\s*(door|puerta)\s*$/i.test(d)) return "domicilio";
  return /sucursal|_suc$|_do$|_(PS|SS)$/i.test(String(servicio || "")) ? "sucursal" : "domicilio";
}
// Servicio por defecto para generar la etiqueta cuando el precio salió de la tabla de respaldo
export const SERVICIO_DEFECTO = {
  andreani: { domicilio: "ground", sucursal: "sucursal" },
  correoArgentino: { domicilio: "standard_dom", sucursal: "standard_suc" },
  oca: { domicilio: "oca_PP", sucursal: "oca_PS" },
  dpd: { domicilio: "next_day_od", sucursal: "next_day_do" },
  urbano: { domicilio: "domicilio" },
};

// El precio de Envía pasa por el factor y el margen del dueño, se redondea y se le aplica el descuento.
export const CARTEL_DEFECTO = "Envío Andreani a todo el país";
export const CFG_DEFECTO = {
  descuento: 0,           // % OFF sobre la cotización (el checkout muestra el precio sin descuento tachado)
  factor: 1,              // multiplica el precio cotizado (para ajustarlo)
  margen: 10,             // margen de seguridad, en %
  redondeo: 100,          // se redondea a la centena (0 = sin redondeo)
  gratis_desde: 0,        // envío gratis desde este monto (0 = no hay)
  modo: "",               // "" = lo que diga ENVIO_MODO | andreani | mas_barato | lista
  carriers: [],           // correos elegidos cuando modo = lista
  auto: false,            // crear la etiqueta sola cuando Mercado Pago aprueba el pago (apagado: Envía solo cotiza)
  cartel: CARTEL_DEFECTO, // cartel de la tienda ("" = sin cartel)
  origen: {},             // remitente y depósito (privado); lo vacío sale de ENVIO_ORIGEN_*
};
export const CAMPOS_ORIGEN = { nombre: 60, telefono: 20, email: 80, calle: 80, numero: 12, localidad: 60, provincia: 30, cp: 8 };

export const RESPALDO_DEFECTO = {}; // { "Córdoba": { domicilio: 12000, sucursal: 9000 }, ... }

const num = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v !== null ? Number(v) : d);

export function cfgEnvio(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    descuento: Math.min(90, Math.max(0, Math.round(num(String(r.descuento ?? "").replace(",", "."), CFG_DEFECTO.descuento)))),
    factor: Math.min(10, Math.max(0.1, num(r.factor, CFG_DEFECTO.factor))),
    margen: Math.min(200, Math.max(0, num(r.margen, CFG_DEFECTO.margen))),
    redondeo: Math.max(0, Math.round(num(r.redondeo, CFG_DEFECTO.redondeo))),
    gratis_desde: Math.max(0, Math.round(num(r.gratis_desde, CFG_DEFECTO.gratis_desde))),
    modo: MODOS[r.modo] ? r.modo : "",
    carriers: listaCorreos(r.carriers),
    auto: r.auto === true,
    cartel: typeof r.cartel === "string" ? r.cartel.slice(0, 60) : CFG_DEFECTO.cartel,
    origen: Object.fromEntries(Object.entries(CAMPOS_ORIGEN)
      .map(([k, max]) => [k, String(r.origen?.[k] ?? "").slice(0, max)])
      .filter(([, v]) => v.trim())),
  };
}

// Datos del remitente que Envía exige para generar una etiqueta
const OBLIGATORIOS_ORIGEN = { nombre: "nombre", telefono: "teléfono", calle: "calle", numero: "número", localidad: "localidad", provincia: "provincia", cp: "código postal" };
export const faltanRemitente = (o) => Object.entries(OBLIGATORIOS_ORIGEN).filter(([k]) => !String(o?.[k] || "").trim()).map(([, v]) => v);

// Teléfono del destinatario (el correo lo exige). "" si el texto no es un número (un @usuario, un mail…).
export function telefonoDe(texto) {
  const s = String(texto || "").trim();
  if (s.includes("@")) return "";
  const d = s.replace(/\D/g, "");
  return d.length >= 8 && d.length <= 15 ? d : "";
}

// Código postal: se queda con los 4 dígitos (también acepta el viejo "C1425ABC")
export const normalizarCp = (s) => (String(s || "").match(/\d{4}/) || [""])[0];

// ---- Piezas: peso y caja ----
export const tieneMedidas = (p) => Number(p?.weight_g) > 0 && Number(p?.height_cm) > 0 && Number(p?.width_cm) > 0 && Number(p?.length_cm) > 0;

// Una entrada por unidad
export function unidadesEnvio(items, products) {
  const byId = new Map(products.flatMap((p) => [[String(p.id), p], [p.slug, p]]));
  const out = [];
  const faltan = [];
  for (const it of items) {
    const p = byId.get(String(it.id));
    if (!p || !tieneMedidas(p)) { faltan.push(it.name || String(it.id)); continue; }
    for (let k = 0; k < it.qty; k++)
      out.push({ sku: p.slug, weight: Math.round(p.weight_g), height: Number(p.height_cm), width: Number(p.width_cm), length: Number(p.length_cm), description: p.name });
  }
  return { unidades: out, faltan: [...new Set(faltan)] };
}

// Peso total y medidas aproximadas del paquete (las cajas se apilan: alto = suma, ancho y largo = el mayor)
export function resumenPaquete(unidades) {
  return {
    peso_g: unidades.reduce((s, u) => s + u.weight, 0),
    alto: Math.round(unidades.reduce((s, u) => s + u.height, 0)),
    ancho: Math.max(0, ...unidades.map((u) => u.width)),
    largo: Math.max(0, ...unidades.map((u) => u.length)),
  };
}

// ---- Elegir el precio de referencia y calcular el que ve el comprador ----
// opciones = [{ carrier, servicio, tipoEntrega, precio, min, max }] (src/lib/envia.js).
// Para cada modalidad se toma la más barata. Devuelve { domicilio: {...}, sucursal: {...} } (solo las que existen).
export function referencias(opciones) {
  const out = {};
  for (const mod of Object.keys(MODALIDADES)) {
    const validas = (opciones || []).filter((o) => o.tipoEntrega === mod && o.precio > 0);
    if (!validas.length) continue;
    const ref = validas.reduce((m, o) => (o.precio < m.precio ? o : m));
    out[mod] = { carrier: ref.carrier, servicio: ref.servicio, ref: Math.round(ref.precio), min: ref.min ?? null, max: ref.max ?? null };
  }
  return out;
}

export function redondear(x, paso) {
  return paso > 0 ? Math.round(x / paso) * paso : Math.round(x);
}

// Precio de lista = referencia × factor × (1 + margen%) → redondeado
export const precioLista = (ref, cfg) => redondear(ref * cfg.factor * (1 + cfg.margen / 100), cfg.redondeo);
// Descuento del dueño (% OFF) sobre un precio ya armado → redondeado
export const conDescuento = (precio, cfg) => (cfg.descuento > 0 ? redondear(precio * (1 - cfg.descuento / 100), cfg.redondeo) : precio);
// Precio que paga el comprador = lista con el descuento aplicado
export const precioFinal = (ref, cfg) => conDescuento(precioLista(ref, cfg), cfg);
// Cartel de la tienda: el texto que pone el dueño. null si está vacío, o si nombra a Andreani
// y la tienda está cotizando con otros correos (no se promete lo que no es).
export function cartelEnvio(texto, andreaniSolo = true) {
  const t = String(texto || "").replace(/\s+/g, " ").trim();
  if (!t || (!andreaniSolo && /andreani/i.test(t))) return null;
  return t;
}

// Origen del depósito si no hay nada en el panel ni en ENVIO_ORIGEN_*
export const ORIGEN_DEFECTO = { localidad: "Salta", provincia: "Salta", cp: "4400" };

export function demoraTexto(min, max) {
  if (!(max > 0) && !(min > 0)) return "";
  if (!(max > 0) || min === max) return `${min || max} ${(min || max) === 1 ? "día hábil" : "días hábiles"}`;
  return `${min > 0 ? min : 1} a ${max} días hábiles`;
}

// Copia compacta para el portapapeles del dueño
export function textoParaAndreani(o) {
  const d = o.shipping_detail || {};
  const dest = d.destino || {};
  const l = [
    `Pedido #${String(o.number || "").padStart(4, "0")}`,
    `Nombre: ${o.customer_name}`,
    o.email ? `Mail: ${o.email}` : null,
    o.contact ? `Teléfono / contacto: ${o.contact}` : null,
    dest.telefono ? `Teléfono para el correo: ${dest.telefono}` : null,
    d.modalidad === "sucursal"
      ? `Entrega: a sucursal ${nombreCorreo(d.carrier || "andreani")} — ${dest.sucursal || "(sin indicar)"}`
      : `Entrega: a domicilio — ${[dest.calle, dest.numero].filter(Boolean).join(" ")}${dest.piso ? `, piso/depto ${dest.piso}` : ""}`,
    `Localidad: ${dest.localidad || ""}, ${dest.provincia || ""} (CP ${dest.cp || ""})`,
    d.peso_g ? `Peso: ${d.peso_g} g` : null,
    d.medidas ? `Medidas: ${d.medidas.alto} × ${d.medidas.ancho} × ${d.medidas.largo} cm (alto × ancho × largo)` : null,
    o.note ? `Nota del cliente: ${o.note}` : null,
  ];
  return l.filter(Boolean).join("\n");
}

// ---- Seguimiento ----
export const linkSeguimiento = (n) => `https://www.andreani.com/#!/informacionEnvio/${encodeURIComponent(String(n || "").trim())}`;

// Correo y link de un pedido. Si el número es el de la etiqueta que creó Envía, se usa el link de Envía
// para los correos que no son Andreani (y en modo prueba, donde el número no existe en Andreani).
export function seguimientoDe(o, tracking = o?.tracking_number) {
  const envia = o?.shipping_detail?.envia;
  const propio = Boolean(envia?.tracking) && envia.tracking === tracking;
  const carrier = (propio && o?.envio_carrier) || o?.shipping_detail?.carrier || "andreani";
  const usarEnvia = propio && /^https:\/\//i.test(envia.trackUrl || "") && (carrier !== "andreani" || envia.ambiente === "sandbox");
  return { carrier, correo: nombreCorreo(carrier), link: usarEnvia ? envia.trackUrl : carrier === "andreani" ? linkSeguimiento(tracking) : "" };
}

// Estados que escribe la tienda en orders.envio_estado y los que manda Envía por el webhook
export const ETIQUETA_ENVIO = {
  creando: "Creando la etiqueta…", creado: "Etiqueta creada", error: "No se pudo crear", revisar: "Hay que revisarlo en Envía", omitido: "No se creó sola",
  created: "Etiqueta creada", pending: "Pendiente", shipped: "En camino", "picked up": "Retirado por el correo", "out for pickup": "Por retirar",
  "out for delivery": "En reparto", "pickup at office": "Esperando en la sucursal", delivered: "Entregado", "delivered at origin": "Devuelto al origen",
  canceled: "Cancelado", delayed: "Demorado", redirected: "Redirigido", "delivery attempt": "Intento de entrega", "1 delivery attempt": "1 intento de entrega",
  "2 delivery attempts": "2 intentos de entrega", "3 delivery attempts": "3 intentos de entrega", lost: "Extraviado", damaged: "Dañado",
  returned: "Devuelto", "return problem": "Problema en la devolución", "address error": "Error en la dirección", undeliverable: "No se pudo entregar", rejected: "Rechazado",
};
export const etiquetaEnvio = (e) => ETIQUETA_ENVIO[String(e || "").toLowerCase()] || String(e || "");
// Estados en los que el dueño tiene que hacer algo
export const envioConProblema = (e) => /^(error|revisar|lost|damaged|returned|return problem|address error|undeliverable|rejected|delivered at origin|canceled|cancelled)$/i.test(String(e || ""));

const EN_CAMINO = /^(shipped|picked up|out for delivery|pickup at office|in transit|redirected|delayed|delivery attempt|[123] delivery attempts?|partially shipped|partially delivered)$/i;
// Estado de Envía → estado del pedido en la tienda (null = no cambia el estado del pedido)
export function estadoPedidoDe(estadoEnvia) {
  const e = String(estadoEnvia || "").trim();
  if (/^delivered$/i.test(e)) return "entregado";
  return EN_CAMINO.test(e) ? "enviado" : null;
}
