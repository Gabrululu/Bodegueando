import webpush, { type PushSubscription } from "web-push";
import { deleteHashFields, getHash, setHashField } from "./kv";

/**
 * Server-only: notificaciones push del navegador (Web Push + VAPID), un canal más junto a
 * Telegram para los mismos avisos (pago recibido, recordatorio de fiado). Llegan aunque la app
 * esté cerrada, sin instalar nada aparte — en iPhone solo si la app está instalada en la
 * pantalla de inicio (iOS 16.4+).
 *
 * Cada cuenta puede tener varios dispositivos suscritos, en un hash `push-devices:<address>` con
 * un campo por dispositivo (el endpoint). Agregar, quitar o limpiar un dispositivo toca solo su
 * campo, así que dos dispositivos que se suscriben a la vez no se pisan (con una lista JSON leída
 * y reescrita entera, el segundo borraba al primero). Las suscripciones que el servicio de push
 * da por muertas (404/410: el usuario las revocó o desinstaló) se borran al intentar mandarles algo.
 *
 * Claves: `npx web-push generate-vapid-keys` → NEXT_PUBLIC_VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY,
 * más VAPID_SUBJECT (un mailto: o URL de contacto que exigen los servicios de push).
 */
const MAX_DEVICES = 5;

const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;
const subject = process.env.VAPID_SUBJECT || "mailto:hola@bodegueando.app";

export const pushConfigured = Boolean(publicKey && privateKey);
if (publicKey && privateKey) webpush.setVapidDetails(subject, publicKey, privateKey);

export type PushPayload = {
  title: string;
  body: string;
  /** Página que se abre al tocar la notificación. */
  url?: string;
  /** Notificaciones con el mismo tag se reemplazan en vez de apilarse. */
  tag?: string;
};

function keyFor(address: string) {
  return `push-devices:${address.toLowerCase()}`;
}

type StoredDevice = { keys: PushSubscription["keys"]; addedAt: number };

/** Valida la forma de una PushSubscription que manda el navegador (sin confiar en nada más). */
export function parseSubscription(value: unknown): PushSubscription | null {
  if (typeof value !== "object" || value === null) return null;
  const { endpoint, keys } = value as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof endpoint !== "string" || !endpoint.startsWith("https://") || endpoint.length > 1000) return null;
  if (typeof keys?.p256dh !== "string" || typeof keys?.auth !== "string") return null;
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** Dispositivos de la cuenta, el más nuevo primero. */
async function readSubscriptions(address: string): Promise<PushSubscription[]> {
  const hash = await getHash(keyFor(address));
  const devices: Array<{ subscription: PushSubscription; addedAt: number }> = [];
  for (const [endpoint, raw] of Object.entries(hash)) {
    try {
      // El cliente REST de Upstash devuelve el JSON ya parseado; el archivo local, el string.
      const stored = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<StoredDevice>;
      const subscription = parseSubscription({ endpoint, keys: stored?.keys });
      if (subscription) devices.push({ subscription, addedAt: Number(stored.addedAt) || 0 });
    } catch {
      // Un valor corrupto no debería impedir avisar a los demás dispositivos.
    }
  }
  return devices.sort((a, b) => b.addedAt - a.addedAt).map((d) => d.subscription);
}

export async function addSubscription(address: string, subscription: PushSubscription): Promise<void> {
  const device: StoredDevice = { keys: subscription.keys, addedAt: Date.now() };
  await setHashField(keyFor(address), subscription.endpoint, JSON.stringify(device));
  // Si se pasa del máximo, se descartan los dispositivos más viejos. Dos recortes concurrentes
  // a lo sumo borran el mismo campo dos veces: nunca un dispositivo recién agregado.
  const extra = (await readSubscriptions(address)).slice(MAX_DEVICES);
  await deleteHashFields(keyFor(address), extra.map((s) => s.endpoint));
}

export async function removeSubscription(address: string, endpoint: string): Promise<void> {
  await deleteHashFields(keyFor(address), [endpoint]);
}

/** Manda `payload` a todos los dispositivos de la cuenta. Devuelve si llegó a alguno. */
export async function sendPushToAddress(address: string, payload: PushPayload): Promise<boolean> {
  if (!pushConfigured) return false;
  const list = await readSubscriptions(address);
  if (list.length === 0) return false;

  const body = JSON.stringify(payload);
  const results = await Promise.all(
    list.map(async (subscription) => {
      try {
        await webpush.sendNotification(subscription, body, { TTL: 24 * 60 * 60, urgency: "high" });
        return { subscription, ok: true, gone: false };
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status !== 404 && status !== 410) console.error("[push] envío falló", status, err);
        return { subscription, ok: false, gone: status === 404 || status === 410 };
      }
    }),
  );

  // Solo se borran los campos muertos: un dispositivo que se suscribió mientras tanto se queda.
  await deleteHashFields(keyFor(address), results.filter((r) => r.gone).map((r) => r.subscription.endpoint));
  return results.some((r) => r.ok);
}
