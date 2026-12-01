"use client";
import { useEffect, useState } from "react";
import { cfgEnvio, conDescuento, cartelEnvio } from "@/lib/envio";
import EnviosAuto from "./EnviosAuto";
import { useAdm, useDatos, q, money, Titulo, Esqueleto, ErrorCarga, mensajeError } from "./ui";

// Andreani es la ÚNICA forma de envío de la tienda (a domicilio o a sucursal). Acá el dueño pone el descuento
// que se aplica sobre la cotización y, más abajo, ajusta cómo se cotiza (EnviosAuto).
export default function Envios() {
  return (
    <>
      <Titulo>Envíos</Titulo>
      <p className="adm-ayuda">La tienda envía solo por <b>Andreani</b>, a domicilio o a sucursal. El costo se calcula con el código postal del cliente y se suma solo al total y a Mercado Pago. El envío real lo despachás vos con tu cuenta de Andreani.</p>
      <div className="adm-caja adm-andreani">
        <span className="adm-ic-envio" aria-hidden>🚚</span>
        <div>
          <b>Envío por Andreani</b>
          <small>Única opción en la tienda · a domicilio o a sucursal</small>
        </div>
      </div>
      <DescuentoEnvio />
      <EnviosAuto />
    </>
  );
}

const EJEMPLO = 10000; // cotización de ejemplo para la vista previa

function DescuentoEnvio() {
  const { db, toast, refrescarTienda } = useAdm();
  const datos = useDatos(async () => {
    const rows = await q(db.from("settings").select("*").eq("key", "envio_cfg"));
    return cfgEnvio(rows?.[0]?.value);
  }, [db]);
  const [valor, setValor] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (datos.data) setValor(String(datos.data.descuento));
  }, [datos.data]);

  if (datos.error && !datos.data) return <ErrorCarga error={datos.error} reintentar={datos.recargar} />;
  if (valor === null) return <Esqueleto filas={1} alto={120} />;

  const pct = cfgEnvio({ descuento: valor }).descuento;
  const fuera = valor !== "" && Number(valor) > 90;
  const sucio = pct !== datos.data.descuento;
  // ejemplo en vivo con el redondeo que ya tiene guardado
  const cfg = { ...datos.data, descuento: pct };
  const final = conDescuento(EJEMPLO, cfg);
  const cartel = cartelEnvio(pct);

  const guardar = async () => {
    setBusy(true);
    // se lee lo último guardado para no pisar el factor, el margen ni el resto de los ajustes
    const { data: fila, error: e1 } = await db.from("settings").select("value").eq("key", "envio_cfg").maybeSingle();
    const { error } = e1 ? { error: e1 } : await db.from("settings").upsert({ key: "envio_cfg", value: cfgEnvio({ ...(fila?.value || {}), descuento: pct }) });
    setBusy(false);
    if (error) return toast(mensajeError(error));
    await refrescarTienda();
    toast(pct > 0 ? `Descuento de envío: ${pct}% ✓` : "Descuento de envío apagado ✓");
    datos.recargar();
  };

  return (
    <section className="adm-desc-envio" aria-labelledby="desc-envio-tit">
      <p className="adm-label" id="desc-envio-tit">Descuento de envío Andreani (%)</p>
      <div className="adm-caja">
        <p className="adm-ayuda">Se descuenta de la cotización de Andreani que ve el cliente. En la tienda aparece el cartel con el número que pongas; con 0 no hay descuento ni cartel.</p>
        <label className="adm-desc-campo">
          <span>Descuento</span>
          <span className="adm-desc-input">
            <input inputMode="numeric" value={valor} placeholder="0" maxLength={2} aria-describedby="desc-envio-ej"
              onChange={(e) => setValor(e.target.value.replace(/\D/g, "").slice(0, 2))} />
            <i aria-hidden>%</i>
          </span>
        </label>
        {fuera && <p className="adm-err">El máximo es 90%.</p>}
        <div className="adm-desc-ej" id="desc-envio-ej" aria-live="polite">
          <span>Ejemplo: cotización <em>{money(EJEMPLO)}</em></span>
          <b>{pct > 0 && <s>{money(EJEMPLO)}</s>} {money(final)}</b>
          <small>{pct > 0 ? `El cliente paga ${money(final)} (ahorra ${money(EJEMPLO - final)}).` : "Sin descuento: el cliente paga la cotización completa."}</small>
        </div>
        <p className="adm-label">Así se ve en la tienda</p>
        {cartel ? (
          <p className="adm-cartel-envio" aria-label={cartel}>🚚 Envío con <b>{pct}% OFF</b> · Andreani</p>
        ) : (
          <p className="adm-ayuda">Con 0% no se muestra ningún cartel.</p>
        )}
        <button className="adm-btn negro" onClick={guardar} disabled={busy || !sucio || fuera}>
          {busy ? "Guardando…" : sucio ? "Guardar descuento" : "Descuento guardado"}
        </button>
      </div>
    </section>
  );
}
