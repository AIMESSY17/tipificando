"use client";
import { useEffect, useState } from "react";
import {
  PROVINCIAS, CORREOS, MODOS, CARTEL_DEFECTO, cfgEnvio, correosActivos, soloAndreani, cartelEnvio,
  faltanRemitente, precioLista, tieneMedidas,
} from "@/lib/envio";
import { useAdm, useDatos, q, money, Interruptor, Segmento, Esqueleto, ErrorCarga, mensajeError } from "./ui";

// Ajustes de envío con Envía: origen, correos, etiqueta automática, cartel, precio, tabla de respaldo y simulador.
// Todo se guarda en settings (envio_cfg y envio_respaldo), que son PRIVADOS: solo los ve el panel y el servidor.
const numero = (v) => String(v ?? "").replace(",", ".");
const soloDecimal = (v) => v.replace(/[^\d.,]/g, "");

export default function EnviosAuto() {
  const { db, api, toast, refrescarTienda } = useAdm();
  const datos = useDatos(async () => {
    const [rows, prods, envia] = await Promise.all([
      q(db.from("settings").select("*").in("key", ["envio_cfg", "envio_respaldo"])),
      q(db.from("products").select("id,name,weight_g,height_cm,width_cm,length_cm").order("sort")),
      api("admin/envio-simulador"),
    ]);
    const m = Object.fromEntries((rows || []).map((r) => [r.key, r.value]));
    return { cfg: cfgEnvio(m.envio_cfg), respaldo: m.envio_respaldo || {}, prods: prods || [], envia: envia.error ? null : envia };
  }, [db]);
  const [cfg, setCfg] = useState(null);
  const [resp, setResp] = useState({});
  const [sucio, setSucio] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (datos.data) { setCfg(datos.data.cfg); setResp(datos.data.respaldo); setSucio(false); }
  }, [datos.data]);
  const set = (k, v) => { setCfg((c) => ({ ...c, [k]: v })); setSucio(true); };
  const setOrigen = (k, v) => { setCfg((c) => ({ ...c, origen: { ...c.origen, [k]: v } })); setSucio(true); };
  const setResp1 = (prov, mod, v) => {
    setResp((r) => {
      const fila = { ...(r[prov] || {}), [mod]: v.replace(/\D/g, "") };
      return { ...r, [prov]: fila };
    });
    setSucio(true);
  };

  // lo que se guarda: números (el panel escribe texto)
  const cfgLimpia = () => cfgEnvio({ ...cfg, factor: numero(cfg.factor), margen: numero(cfg.margen) });
  const respLimpio = () => {
    const out = {};
    for (const [prov, f] of Object.entries(resp)) {
      const dom = parseInt(f.domicilio, 10), suc = parseInt(f.sucursal, 10);
      if (dom > 0 || suc > 0) out[prov] = { ...(dom > 0 ? { domicilio: dom } : {}), ...(suc > 0 ? { sucursal: suc } : {}) };
    }
    return out;
  };

  const guardar = async () => {
    setBusy(true);
    // el descuento se edita aparte (DescuentoEnvio): se conserva el último guardado
    const { data: fila, error: e1 } = await db.from("settings").select("value").eq("key", "envio_cfg").maybeSingle();
    const nueva = cfgEnvio({ ...cfgLimpia(), descuento: cfgEnvio(fila?.value).descuento });
    const { error } = e1 ? { error: e1 } : await db.from("settings").upsert([{ key: "envio_cfg", value: nueva }, { key: "envio_respaldo", value: respLimpio() }]);
    setBusy(false);
    if (error) return toast(mensajeError(error));
    await refrescarTienda();
    setCfg(nueva);
    setSucio(false);
    toast("Ajustes de envío guardados ✓");
  };

  if (datos.error && !datos.data) return <ErrorCarga error={datos.error} reintentar={datos.recargar} />;
  if (!cfg) return <Esqueleto filas={2} alto={52} />;

  const { envia, prods } = datos.data;
  const sinMedidas = prods.filter((p) => !tieneMedidas(p));
  const c = cfgEnvio({ ...cfg, factor: numero(cfg.factor), margen: numero(cfg.margen) });
  // lo que se está usando: lo del panel o, si no se tocó, lo configurado por defecto
  const porDefecto = envia?.porDefecto || { modo: "andreani", correos: ["andreani"] };
  const modo = c.modo || porDefecto.modo;
  const activos = c.modo ? correosActivos(c, { carriers: porDefecto.correos }).correos : porDefecto.correos;
  const andreaniSolo = soloAndreani(activos);
  const elegirModo = (m) => {
    setCfg((x) => ({ ...x, modo: m, carriers: x.carriers.length ? x.carriers : porDefecto.correos }));
    setSucio(true);
  };
  const marcar = (k, si) => {
    const lista = si ? [...new Set([...activos, k])] : activos.filter((x) => x !== k);
    if (!lista.length) return toast("Tiene que quedar al menos un correo");
    setCfg((x) => ({ ...x, modo: "lista", carriers: lista }));
    setSucio(true);
  };

  const origen = { ...(envia?.origenBase || {}) };
  for (const [k, v] of Object.entries(cfg.origen)) if (String(v).trim()) origen[k] = v;
  const falta = faltanRemitente(origen);
  const cartel = cartelEnvio(c.cartel, andreaniSolo);
  const campo = (k, titulo, extra = {}) => (
    <label>{titulo}
      <input value={cfg.origen[k] ?? ""} placeholder={envia?.origenBase?.[k] || ""} onChange={(e) => setOrigen(k, e.target.value)} {...extra} />
    </label>
  );

  return (
    <>
      <EstadoEnvia envia={envia} />
      {sinMedidas.length > 0 && (
        <div className="adm-alerta">Faltan peso o medidas en {sinMedidas.length} {sinMedidas.length === 1 ? "pieza" : "piezas"} ({sinMedidas.map((p) => p.name).join(", ")}). Sin eso no se puede cotizar: cargalos en Piezas.</div>
      )}

      <p className="adm-label">Origen y remitente <small>(desde dónde sale el paquete)</small></p>
      <div className="adm-grupo campos">
        {campo("nombre", "Nombre de quien envía", { autoComplete: "off" })}
        <div className="adm-dos">
          {campo("telefono", "Teléfono", { inputMode: "tel" })}
          {campo("email", "Mail", { inputMode: "email", autoCapitalize: "none" })}
        </div>
        <div className="adm-dos">
          {campo("calle", "Calle")}
          {campo("numero", "Número")}
        </div>
        <div className="adm-dos">
          {campo("localidad", "Localidad")}
          {campo("cp", "Código postal", { inputMode: "numeric" })}
        </div>
        <label>Provincia
          <select value={cfg.origen.provincia || envia?.origenBase?.provincia || "Salta"} onChange={(e) => setOrigen("provincia", e.target.value)}>
            {PROVINCIAS.map((p) => <option key={p}>{p}</option>)}
          </select>
        </label>
        {falta.length > 0
          ? <p className="adm-ayuda adm-aviso">Para crear etiquetas falta: {falta.join(", ")}.</p>
          : <p className="adm-ayuda">Estos datos van en la etiqueta. No se muestran en la tienda.</p>}
      </div>

      <p className="adm-label">Correos</p>
      <Segmento valor={modo} opciones={Object.entries(MODOS)} onChange={elegirModo} />
      <p className="adm-ayuda">
        {modo === "andreani" ? "La tienda cotiza y envía solo con Andreani."
          : modo === "mas_barato" ? "En cada compra se elige el correo más barato para ese destino. El cliente ve cuál es."
          : "Se cotizan los que marques y gana el más barato de ellos. El cliente ve cuál es."}
      </p>
      {modo === "lista" && (
        <div className="adm-grupo">
          {Object.entries(CORREOS).map(([k, nombre]) => (
            <div className="adm-check" key={k}>
              <span>{nombre}</span>
              <Interruptor label={nombre} checked={activos.includes(k)} onChange={(v) => marcar(k, v)} />
            </div>
          ))}
        </div>
      )}

      <p className="adm-label">Etiqueta</p>
      <div className="adm-grupo">
        <div className="adm-check">
          <span>Crearla sola al pagarse<small className="adm-ayuda">Cada etiqueta se descuenta de tu saldo en Envía. Apagado: la creás desde cada pedido.</small></span>
          <Interruptor label="Crear la etiqueta sola al pagarse" checked={cfg.auto} onChange={(v) => set("auto", v)} />
        </div>
      </div>

      <p className="adm-label">Cartel de la tienda</p>
      <div className="adm-grupo campos">
        <label>Texto <small>(vacío = sin cartel)</small>
          <input value={cfg.cartel} maxLength={60} placeholder={CARTEL_DEFECTO} onChange={(e) => set("cartel", e.target.value)} />
        </label>
        {cartel ? <p className="adm-cartel-envio">🚚 {cartel}</p>
          : c.cartel.trim() ? <p className="adm-ayuda adm-aviso">No se va a mostrar: nombra a Andreani y la tienda está cotizando también con otros correos. Cambiá el texto o elegí «Solo Andreani».</p>
          : <p className="adm-ayuda">No se muestra ningún cartel.</p>}
      </div>

      <p className="adm-label">Precio del envío</p>
      <div className="adm-grupo campos">
        <div className="adm-dos">
          <label>Margen (%)<input inputMode="decimal" value={cfg.margen} onChange={(e) => set("margen", soloDecimal(e.target.value))} /></label>
          <label>Factor de ajuste<input inputMode="decimal" value={cfg.factor} onChange={(e) => set("factor", soloDecimal(e.target.value))} /></label>
        </div>
        <div className="adm-dos">
          <label>Redondear a <small>($, 0 = no)</small><input inputMode="numeric" value={cfg.redondeo} onChange={(e) => set("redondeo", e.target.value.replace(/\D/g, ""))} /></label>
          <label>Envío gratis desde <small>($, 0 = nunca)</small><input inputMode="numeric" value={cfg.gratis_desde || ""} placeholder="0" onChange={(e) => set("gratis_desde", e.target.value.replace(/\D/g, ""))} /></label>
        </div>
        <p className="adm-ayuda">Precio = cotización de Envía × factor × (1 + margen) → redondeado. Ej: $10.000 con factor {c.factor} y margen {c.margen}% → <b>{money(precioLista(10000, c))}</b>. Después se aplica el descuento de envío de arriba. Para cobrar justo lo que cotiza, poné factor 1 y margen 0.</p>
      </div>

      <details className="adm-detalles">
        <summary>Tabla de respaldo por provincia <small>(se usa solo si Envía no responde)</small></summary>
        <p className="adm-ayuda">Poné el precio del envío para el cliente (no se le aplica factor ni margen; el descuento de envío sí). Si dejás una provincia vacía y Envía falla, el cliente ve «Envío a coordinar».</p>
        <div className="adm-respaldo">
          <span /><b>A domicilio</b><b>A sucursal</b>
          {PROVINCIAS.map((p) => (
            <div key={p} className="adm-respaldo-fila">
              <span>{p}</span>
              <input inputMode="numeric" placeholder="$" value={resp[p]?.domicilio ?? ""} onChange={(e) => setResp1(p, "domicilio", e.target.value)} aria-label={`${p}, a domicilio`} />
              <input inputMode="numeric" placeholder="$" value={resp[p]?.sucursal ?? ""} onChange={(e) => setResp1(p, "sucursal", e.target.value)} aria-label={`${p}, a sucursal`} />
            </div>
          ))}
        </div>
      </details>

      <button className="adm-btn negro" onClick={guardar} disabled={busy || !sucio}>{busy ? "Guardando…" : sucio ? "Guardar ajustes de envío" : "Ajustes guardados"}</button>

      <Simulador cfg={c} respaldo={respLimpio()} prods={prods.filter(tieneMedidas)} />
    </>
  );
}

// Aviso arriba de todo: qué está conectado y qué falta
function EstadoEnvia({ envia }) {
  if (!envia) return <div className="adm-alerta" role="alert">No pude revisar la conexión con Envía. Probá recargar.</div>;
  const avisar = envia.soporte ? "" : " Avisale a quien te hizo la tienda.";
  const avisos = [];
  if (!envia.activo) avisos.push(`Envía no está conectado: la tienda usa solo la tabla de respaldo (o «Envío a coordinar») y no crea etiquetas.${envia.soporte ? " Falta ENVIA_TOKEN en Vercel." : avisar}`);
  else if (envia.ambiente === "sandbox") avisos.push(`Modo prueba de Envía: las etiquetas y los números de seguimiento no son reales.${envia.soporte ? " Para producción: ENVIA_AMBIENTE=produccion con un token de producción." : avisar}`);
  if (!envia.sql) avisos.push(envia.soporte ? "Falta correr supabase/envios.sql en Supabase: sin eso no se crean etiquetas." : `Falta una actualización de la base de datos para las etiquetas.${avisar}`);
  if (envia.activo && !envia.webhook) avisos.push(envia.soporte ? "Falta ENVIA_WEBHOOK_TOKEN: el seguimiento no va a actualizar los pedidos." : `El seguimiento automático todavía no está activado.${avisar}`);
  return (
    <>
      {avisos.length > 0
        ? <div className="adm-alerta" role="alert">{avisos.map((t) => <span key={t}>⚠ {t}</span>)}</div>
        : <p className="adm-ayuda">✓ Envía conectado: el envío se cotiza con el código postal del cliente y la etiqueta se crea al pagarse.</p>}
      {envia.webhookUrl && <p className="adm-ayuda">URL del webhook para Envía: <span className="mono">{envia.webhookUrl}</span></p>}
    </>
  );
}

function Simulador({ cfg, respaldo, prods }) {
  const { api } = useAdm();
  const [d, setD] = useState({ cp: "2000", peso: "1000", alto: "20", ancho: "20", largo: "20", provincia: "" });
  const [pideProvincia, setPideProvincia] = useState(false);
  const [r, setR] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const cambiar = (k, v) => setD((x) => ({ ...x, [k]: v }));
  const entero = (k) => (e) => cambiar(k, e.target.value.replace(/\D/g, ""));
  const desdePieza = (id) => {
    const p = prods.find((x) => String(x.id) === id);
    if (p) setD((x) => ({ ...x, peso: String(p.weight_g), alto: String(p.height_cm), ancho: String(p.width_cm), largo: String(p.length_cm) }));
  };

  const correr = async () => {
    setErr(""); setR(null); setBusy(true);
    const j = await api("admin/envio-simulador", "POST", {
      cp: d.cp, pesoGramos: d.peso, alto: d.alto, ancho: d.ancho, largo: d.largo, provincia: pideProvincia ? d.provincia : "", cfg, respaldo,
    });
    setBusy(false);
    if (j.faltaProvincia) setPideProvincia(true);
    if (j.error) return setErr(j.error);
    setR(j);
  };

  return (
    <>
      <p className="adm-label">Simulador <small>(usa lo que escribiste, aunque no esté guardado)</small></p>
      <div className="adm-grupo campos">
        <div className="adm-dos">
          <label>CP de destino<input inputMode="numeric" value={d.cp} onChange={(e) => { cambiar("cp", e.target.value.slice(0, 8)); setPideProvincia(false); }} /></label>
          <label>Peso (gramos)<input inputMode="numeric" value={d.peso} onChange={entero("peso")} /></label>
        </div>
        {pideProvincia && (
          <label>Provincia
            <select value={d.provincia} onChange={(e) => cambiar("provincia", e.target.value)}>
              <option value="">Elegí la provincia</option>
              {PROVINCIAS.map((p) => <option key={p}>{p}</option>)}
            </select>
          </label>
        )}
        <div className="adm-tres">
          <label>Alto (cm)<input inputMode="numeric" value={d.alto} onChange={entero("alto")} /></label>
          <label>Ancho (cm)<input inputMode="numeric" value={d.ancho} onChange={entero("ancho")} /></label>
          <label>Largo (cm)<input inputMode="numeric" value={d.largo} onChange={entero("largo")} /></label>
        </div>
        {prods.length > 0 && (
          <label>Usar el paquete de una pieza
            <select value="" onChange={(e) => desdePieza(e.target.value)}>
              <option value="">Elegir…</option>
              {prods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        <button className="adm-btn negro" onClick={correr} disabled={busy}>{busy ? "Cotizando…" : "Cotizar"}</button>
      </div>
      {err && <p className="adm-err" role="alert">{err}</p>}
      {r && (
        <>
          <p className="adm-ayuda">De {r.origen} a {r.destino}</p>
          {r.fuente === "envia" ? (
            <div className="adm-sim-fuente es-envia">✓ Cotización en vivo de Envía{r.ambiente === "sandbox" ? " (modo prueba: los precios pueden no ser los reales)" : ""}</div>
          ) : (
            <div className="adm-sim-fuente es-tabla" role="alert">
              <b>{r.fuente === "respaldo" ? "Se usó la tabla de respaldo" : "Sin precio: el cliente vería «Envío a coordinar»"}</b>
              <span>{r.motivo}</span>
            </div>
          )}
          {r.opciones.length > 0 && (
            <>
              <p className="adm-label">Correos y precios de Envía</p>
              <div className="adm-caja">
                {r.opciones.map((o, i) => (
                  <div className="adm-dato" key={i}>
                    <span>{o.correo} · {o.modalidad}{o.dias ? <small> · {o.dias}</small> : null}</span>
                    <b>{money(o.precio)}</b>
                  </div>
                ))}
              </div>
            </>
          )}
          {r.comprador.length > 0 && (
            <>
              <p className="adm-label">Lo que pagaría el comprador</p>
              <div className="adm-caja">
                {r.comprador.map((x) => (
                  <div className="adm-dato" key={x.modalidad}>
                    <span>{x.modalidad} · {x.correo}{x.demora ? <small> · {x.demora}</small> : null}</span>
                    <b>{x.lista > x.final && <s className="adm-sim-antes">{money(x.lista)}</s>} {money(x.final)}</b>
                  </div>
                ))}
                {r.descuento > 0 && <p className="adm-ayuda">Incluye tu descuento de envío del {r.descuento}%.</p>}
              </div>
            </>
          )}
        </>
      )}
    </>
  );
}
