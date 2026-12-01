import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/server";
import { crearEnvioDePedido } from "@/lib/despacho";
import { esUuid } from "@/lib/pagos";

// Botón «Crear envío en Envía» del pedido (cuando no se creó solo o falló). Solo admins.
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req) {
  if (!(await requireAdmin(req))) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  const id = String(body.id || "");
  if (!esUuid(id)) return NextResponse.json({ error: "Pedido inválido" }, { status: 400 });
  const r = await crearEnvioDePedido(id, { manual: true, forzar: body.forzar === true }).catch((e) => ({ ok: false, motivo: String(e?.message || e) }));
  if (!r.ok) return NextResponse.json({ error: r.motivo, confirmar: Boolean(r.confirmar) }, { status: 409 });
  return NextResponse.json(r);
}
