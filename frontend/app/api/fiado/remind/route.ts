import { NextRequest, NextResponse } from "next/server";
import { createPublicClient, http, isAddress, isHex, type Address, type Hex } from "viem";
import { arbitrumSepolia } from "viem/chains";
import { fiadoScoringAbi, fiadoScoringAddress } from "@/lib/contracts";
import { accountActionMessage } from "@/lib/accountActionMessage";
import { getOrCreateCode } from "@/lib/bodegaCodes";
import { getExchangeRates } from "@/lib/exchangeRate";
import { deleteKey, setIfNotExists } from "@/lib/kv";
import { verifyBodegaOwner } from "@/lib/ownerAuth";
import { sendPushToAddress } from "@/lib/push";
import { getChatIdForBodega, sendTelegramMessage } from "@/lib/telegram";

/**
 * "Recordarle" desde la lista de "Quién te debe": le manda al cliente un aviso de su deuda de
 * fiado con una bodega, por Telegram (si vinculó un chat) y como notificación push (si activó
 * las notificaciones en algún dispositivo, ver lib/push.ts).
 *
 * A diferencia de /api/telegram/notify, acá quien llama no elige el texto: el mensaje se arma en
 * el servidor con la deuda leída on-chain (`FiadoScoring.getFiadoDebt`), y solo se manda si de
 * verdad hay deuda. Además, como mucho un recordatorio por día por par bodega/cliente, para que
 * nadie pueda usar la ruta para molestar a un cliente.
 *
 * Solo la dueña de la bodega puede mandarlo: exige su firma sobre ese cliente en particular
 * (lib/accountActionMessage.ts + lib/ownerAuth.ts). Si no, cualquiera podría gastar el
 * recordatorio del día de una bodega ajena o mandarlo sin que la bodega lo pidiera.
 */
const rpcUrl = process.env.NEXT_PUBLIC_ARBITRUM_SEPOLIA_RPC_URL;
const MIN_DEBT_USD = 0.005;

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const bodega = body?.bodega;
  const customer = body?.customer;

  if (typeof bodega !== "string" || !isAddress(bodega) || typeof customer !== "string" || !isAddress(customer)) {
    return NextResponse.json({ error: "bodega and customer must be valid addresses" }, { status: 400 });
  }
  const signature = body?.signature;
  const issuedAt = Number(body?.issuedAt);
  if (typeof signature !== "string" || !isHex(signature)) {
    return NextResponse.json({ error: "signature is required" }, { status: 400 });
  }

  const auth = await verifyBodegaOwner({
    bodega: bodega as Address,
    message: accountActionMessage("fiado-remind", bodega, issuedAt, { cliente: customer.toLowerCase() }),
    signature: signature as Hex,
    issuedAt,
  });
  if (!auth.ok) {
    return NextResponse.json({ sent: false, reason: auth.reason }, { status: auth.status });
  }
  if (!fiadoScoringAddress) {
    return NextResponse.json({ sent: false, reason: "not_configured" });
  }

  const client = createPublicClient({ chain: arbitrumSepolia, transport: http(rpcUrl) });
  const debt = (await client.readContract({
    address: fiadoScoringAddress,
    abi: fiadoScoringAbi,
    functionName: "getFiadoDebt",
    args: [bodega as Address, customer as Address],
  })) as bigint;
  const debtUsd = Number(debt) / 1e18;
  if (debtUsd <= MIN_DEBT_USD) {
    return NextResponse.json({ sent: false, reason: "no_debt" });
  }

  const chatId = await getChatIdForBodega(customer);

  const today = new Date().toISOString().slice(0, 10);
  const onceKey = `fiado-remind:${bodega.toLowerCase()}:${customer.toLowerCase()}:${today}`;
  if (!(await setIfNotExists(onceKey, "1"))) {
    return NextResponse.json({ sent: false, reason: "already_reminded_today" });
  }

  const [{ usdPen }, bodegaCode] = await Promise.all([getExchangeRates(), getOrCreateCode("bodega", bodega)]);
  const soles = (debtUsd * usdPen).toFixed(2);
  const text =
    `🔔 Recordatorio de Bodegueando\n` +
    `Tienes S/ ${soles} pendiente de fiado en la bodega #${bodegaCode}.\n` +
    `Puedes pagarlo desde la app, escribiendo el código de la bodega.`;

  const [telegram, push] = await Promise.all([
    chatId ? sendTelegramMessage(chatId, text) : Promise.resolve(false),
    sendPushToAddress(customer, {
      title: "Recordatorio de fiado",
      body: `Tienes S/ ${soles} pendiente en la bodega #${bodegaCode}. Toca para pagarlo.`,
      // La misma página que abre el QR de la bodega: ya trae la bodega cargada para pagarle.
      url: `/pagar/${bodegaCode}`,
      tag: `fiado-remind:${bodega.toLowerCase()}`,
    }),
  ]);
  if (!telegram && !push) {
    // No llegó por ningún canal: no cuenta como el recordatorio del día.
    await deleteKey(onceKey);
    return NextResponse.json({ sent: false, reason: chatId ? "send_failed" : "not_linked" });
  }
  return NextResponse.json({ sent: true, telegram, push });
}
