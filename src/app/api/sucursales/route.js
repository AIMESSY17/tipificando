import { NextResponse } from "next/server";
import { sucursales } from "@/lib/envia";
import { correoValido, normalizarCp } from "@/lib/envio";

// Sucursales donde retirar, cerca del código postal del comprador (para el selector del checkout).
// Si Envía no responde, devuelve la lista vacía y el checkout deja escribir la sucursal a mano.
export async function GET(req) {
  const q = new URL(req.url).searchParams;
  const cp = normalizarCp(q.get("cp"));
  const correo = correoValido(q.get("correo") || "andreani");
  if (cp.length !== 4 || !correo) return NextResponse.json({ sucursales: [] }, { status: 400 });
  const lista = await sucursales(correo, cp).catch(() => []);
  return NextResponse.json({
    sucursales: lista.map(({ codigo, nombre, calle, numero, localidad, km }) => ({ codigo, nombre, direccion: `${[calle, numero].filter(Boolean).join(" ")}, ${localidad}`, km })),
  });
}
