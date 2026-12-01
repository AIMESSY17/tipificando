// Prueba la integración con Envía usando el mismo código de la tienda (src/lib/envia.js).
//   node --env-file=.env.local scripts/probar-envia.mjs           → cotiza a 3 destinos y busca sucursales
//   node --env-file=.env.local scripts/probar-envia.mjs --crear   → además genera un envío de PRUEBA (solo sandbox)
// No muestra el token ni escribe en la base.
import { register } from "node:module";

// Deja importar el código de Next desde Node: alias "@/", "server-only" y "next/cache" (sin cache).
const ganchos = `
export async function resolve(spec, ctx, next) {
  if (spec === "server-only") return { url: "data:text/javascript,", shortCircuit: true };
  if (spec === "next/cache") return { url: "data:text/javascript,export const unstable_cache = (f) => f;", shortCircuit: true };
  if (spec.startsWith("@/")) return { url: new URL("../src/" + spec.slice(2) + ".js", ${JSON.stringify(import.meta.url)}).href, shortCircuit: true };
  return next(spec, ctx);
}
export async function load(url, ctx, next) {
  return url.includes("/src/") ? next(url, { ...ctx, format: "module" }) : next(url, ctx);
}`;
register("data:text/javascript," + encodeURIComponent(ganchos));

const { cotizar, crearEnvio, pedirSucursales, ambienteEnvia, enviaActivo, origenEnvio, geocodificar } = await import("@/lib/envia");

const origen = origenEnvio({});
console.log(`Ambiente: ${ambienteEnvia()} · origen: ${origen.localidad}, ${origen.provincia} (CP ${origen.cp})`);
if (!enviaActivo()) {
  console.error("Falta ENVIA_TOKEN (cargalo en .env.local y corré con --env-file=.env.local).");
  process.exit(1);
}

const PAQUETE = { pesoGramos: 1200, alto: 15, ancho: 22, largo: 22, declarado: 30000 };
const DESTINOS = [["Cerca de Salta", "4440"], ["CABA", "1425"], ["Patagonia", "9410"]];
let fallas = 0;
for (const [titulo, cp] of DESTINOS) {
  try {
    const zona = await geocodificar(cp);
    const r = await cotizar({ cpDestino: cp, ...zona, ...PAQUETE });
    console.log(`\n${titulo} (CP ${cp}, ${zona?.localidad}, ${zona?.provincia}):`);
    if (!r.length) { console.log("  sin opciones"); fallas++; }
    for (const o of r) console.log(`  ${o.carrier} ${o.servicio} (${o.tipoEntrega}): $${o.precio} ${o.dias}`);
  } catch (e) {
    fallas++;
    console.log(`\n${titulo} (CP ${cp}): ERROR ${e.message}`);
  }
}

const sucs = await pedirSucursales("andreani", "9410").catch((e) => (console.log("Sucursales: ERROR " + e.message), []));
console.log(`\nSucursales Andreani cerca de 9410: ${sucs.length}${sucs[0] ? ` (ej: ${sucs[0].codigo} ${sucs[0].nombre})` : ""}`);

if (process.argv.includes("--crear")) {
  if (ambienteEnvia() !== "sandbox") {
    console.error("\n--crear solo corre en sandbox: en producción compraría una etiqueta real.");
    process.exit(1);
  }
  // remitente y comprador de mentira, solo para el sandbox
  const cfg = { origen: { nombre: "Prueba Taller", telefono: "3875550000", calle: "Caseros", numero: "100" } };
  const base = { number: 9999, customer_name: "Comprador De Prueba", contact: "1155550000", email: "prueba@example.com", subtotal: 30000 };
  const detalle = { coordinar: false, carrier: "andreani", peso_g: PAQUETE.pesoGramos, medidas: { alto: PAQUETE.alto, ancho: PAQUETE.ancho, largo: PAQUETE.largo } };
  const destino = { provincia: "CABA", localidad: "Palermo", cp: "1425", telefono: "1155550000" };
  const [suc] = await pedirSucursales("andreani", "1425").catch(() => []);
  const casos = [
    ["a domicilio", { modalidad: "domicilio", calle: "Av. Santa Fe", numero: "3200" }, "ground"],
    ...(suc ? [["a sucursal", { modalidad: "sucursal", sucursal: suc.nombre, sucursal_codigo: suc.codigo, sucursal_dir: suc }, "sucursal"]] : []),
  ];
  for (const [titulo, extra, servicio] of casos) {
    try {
      const r = await crearEnvio({ ...base, shipping_detail: { ...detalle, modalidad: extra.modalidad, servicio, destino: { ...destino, ...extra } } }, { cfg });
      console.log(`\nEnvío de prueba ${titulo}: seguimiento ${r.tracking}\n  etiqueta: ${r.etiqueta || "(sin link)"}\n  costo: ${r.costo ?? "?"}`);
    } catch (e) {
      fallas++;
      console.log(`\nEnvío de prueba ${titulo}: ERROR ${e.message}`);
    }
  }
}
process.exit(fallas ? 1 : 0);
