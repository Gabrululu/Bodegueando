import { NextRequest, NextResponse } from "next/server";
import { isAddress, isHex, type Address, type Hex } from "viem";
import { accountActionMessage, pushDeviceTag } from "@/lib/accountActionMessage";
import { verifyAccountOwner } from "@/lib/ownerAuth";
import { addSubscription, parseSubscription, pushConfigured, removeSubscription, sendPushToAddress } from "@/lib/push";

/**
 * Suscribe este dispositivo a las notificaciones push de una cuenta (bodega o comprador).
 *
 * POST exige la firma de la dueña sobre ese dispositivo (el hash del endpoint va en el mensaje
 * firmado): quien se suscribe recibe los avisos de pago de la cuenta, así que nadie debería poder
 * suscribir su navegador a una cuenta ajena. Al suscribirse se manda un aviso de prueba.
 *
 * DELETE no pide firma: el endpoint de push es una URL secreta e impredecible que solo conoce el
 * navegador suscrito, así que tenerla ya prueba que es ese dispositivo.
 */
export async function POST(request: NextRequest) {
  if (!pushConfigured) return NextResponse.json({ error: "push not configured", reason: "not_configured" }, { status: 503 });

  const body = await request.json().catch(() => null);
  const address = body?.address;
  const subscription = parseSubscription(body?.subscription);
  const signature = body?.signature;
  const issuedAt = Number(body?.issuedAt);

  if (typeof address !== "string" || !isAddress(address)) {
    return NextResponse.json({ error: "address must be a valid address" }, { status: 400 });
  }
  if (!subscription) return NextResponse.json({ error: "invalid push subscription" }, { status: 400 });
  if (typeof signature !== "string" || !isHex(signature)) {
    return NextResponse.json({ error: "signature is required" }, { status: 400 });
  }

  const auth = await verifyAccountOwner({
    account: address as Address,
    message: accountActionMessage("push-subscribe", address, issuedAt, { dispositivo: pushDeviceTag(subscription.endpoint) }),
    signature: signature as Hex,
    issuedAt,
  });
  if (!auth.ok) {
    return NextResponse.json({ error: "No pudimos verificar que esta cuenta sea tuya.", reason: auth.reason }, { status: auth.status });
  }

  await addSubscription(address, subscription);
  const delivered = await sendPushToAddress(address, {
    title: "Notificaciones activadas",
    body: "Acá vas a ver tus pagos y avisos de Bodegueando.",
    url: "/app",
    tag: "push-test",
  });
  return NextResponse.json({ subscribed: true, delivered });
}

export async function DELETE(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const address = body?.address;
  const endpoint = body?.endpoint;
  if (typeof address !== "string" || !isAddress(address) || typeof endpoint !== "string") {
    return NextResponse.json({ error: "address and endpoint are required" }, { status: 400 });
  }
  await removeSubscription(address, endpoint);
  return NextResponse.json({ subscribed: false });
}
