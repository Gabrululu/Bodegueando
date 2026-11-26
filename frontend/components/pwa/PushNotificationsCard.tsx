"use client";

import { useEffect, useState } from "react";
import type { Address, Hex } from "viem";
import { pushDeviceTag, signAccountAction } from "@/lib/accountActionMessage";
import {
  cardClass,
  mutedTextClass,
  outlineButtonClass,
  primaryButtonClass,
  primaryButtonStyle,
  sectionTitleClass,
} from "@/lib/bodega/ui";

const VAPID_PUBLIC_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;

type Status =
  | "checking"
  /** El navegador no soporta push, o la app corre sin service worker (en desarrollo). */
  | "unsupported"
  /** iPhone: push solo funciona con la app instalada en la pantalla de inicio. */
  | "needs-install"
  | "denied"
  | "off"
  | "on";

/** La suscripción es del navegador, no de la cuenta: se recuerda a qué cuenta se registró. */
function accountKey(address: string) {
  return `bodegueando:push:${address.toLowerCase()}`;
}

function readRegisteredEndpoint(address: string): string | null {
  try {
    return window.localStorage.getItem(accountKey(address));
  } catch {
    return null;
  }
}

function writeRegisteredEndpoint(address: string, endpoint: string | null) {
  try {
    if (endpoint) window.localStorage.setItem(accountKey(address), endpoint);
    else window.localStorage.removeItem(accountKey(address));
  } catch {
    // Sin localStorage: la tarjeta volverá a ofrecer activarlas, sin otro efecto.
  }
}

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padded = (base64 + "=".repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function isIos(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (ua.includes("Macintosh") && navigator.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return registration ? registration.pushManager.getSubscription() : null;
}

/**
 * Al cerrar sesión: este dispositivo deja de recibir los avisos de todas las cuentas que lo
 * suscribieron. Si no, en un celular compartido la próxima persona seguiría viendo los cobros y
 * fiados de la anterior. Se anula la suscripción en el navegador (el servicio de push responde
 * 410 y lib/push.ts la borra sola aunque el DELETE no llegue). Nunca lanza: cerrar sesión no
 * debería fallar por esto.
 */
export async function unregisterPushOnThisDevice(): Promise<void> {
  try {
    const addresses: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key?.startsWith("bodegueando:push:")) addresses.push(key.slice("bodegueando:push:".length));
    }
    const subscription = "serviceWorker" in navigator ? await currentSubscription() : null;
    if (subscription) {
      await Promise.all(
        addresses.map((address) =>
          fetch("/api/push/subscribe", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ address, endpoint: subscription.endpoint }),
          }).catch(() => {}),
        ),
      );
      await subscription.unsubscribe();
    }
    addresses.forEach((address) => writeRegisteredEndpoint(address, null));
  } catch (err) {
    console.error("[push] no se pudo anular la suscripción al salir", err);
  }
}

/**
 * Activar/desactivar las notificaciones push de esta cuenta en este dispositivo (lib/push.ts):
 * avisos de pago para la bodega, recordatorios de fiado para el cliente. Mismos avisos que
 * Telegram, sin tener que instalar ni vincular nada más.
 */
export function PushNotificationsCard({
  address,
  signAsOwner,
  description,
}: {
  address: Address;
  signAsOwner: ((message: string) => Promise<Hex>) | null;
  description: string;
}) {
  const [status, setStatus] = useState<Status>("checking");
  const [isBusy, setIsBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function check(): Promise<Status> {
      const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
      if (!supported) return isIos() && !isStandalone() ? "needs-install" : "unsupported";
      if (!VAPID_PUBLIC_KEY || !(await navigator.serviceWorker.getRegistration("/"))) return "unsupported";
      if (Notification.permission === "denied") return "denied";
      const subscription = await currentSubscription();
      return subscription && readRegisteredEndpoint(address) === subscription.endpoint ? "on" : "off";
    }
    check()
      .catch(() => "unsupported" as const)
      .then((next) => {
        if (!cancelled) setStatus(next);
      });
    return () => {
      cancelled = true;
    };
  }, [address]);

  async function handleEnable() {
    if (!signAsOwner || !VAPID_PUBLIC_KEY) return;
    setIsBusy(true);
    setMessage(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setStatus(permission === "denied" ? "denied" : "off");
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
        }));
      // Quien se suscribe recibe los avisos de esta cuenta: la ruta exige la firma de la dueña.
      const { issuedAt, signature } = await signAccountAction(signAsOwner, "push-subscribe", address, {
        dispositivo: pushDeviceTag(subscription.endpoint),
      });
      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address, subscription: subscription.toJSON(), issuedAt, signature }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error);
      writeRegisteredEndpoint(address, subscription.endpoint);
      setStatus("on");
      setMessage("Listo. Te mandamos una notificación de prueba.");
    } catch (err) {
      console.error("[push] no se pudo activar", err);
      setMessage("No pudimos activar las notificaciones. Intenta de nuevo.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleDisable() {
    setIsBusy(true);
    setMessage(null);
    try {
      const subscription = await currentSubscription();
      if (subscription) {
        await fetch("/api/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address, endpoint: subscription.endpoint }),
        });
      }
      writeRegisteredEndpoint(address, null);
      setStatus("off");
    } catch {
      setMessage("No pudimos desactivarlas. Intenta de nuevo.");
    } finally {
      setIsBusy(false);
    }
  }

  if (status === "checking" || status === "unsupported") return null;

  return (
    <section className={cardClass}>
      <h2 className={sectionTitleClass}>Notificaciones en este celular</h2>
      <p className={mutedTextClass}>{description}</p>

      {status === "needs-install" && (
        <p className={mutedTextClass}>
          En iPhone, primero agrega Bodegueando a tu pantalla de inicio (Compartir → “Agregar a inicio”) y ábrela desde
          ahí para activar las notificaciones.
        </p>
      )}
      {status === "denied" && (
        <p className={mutedTextClass}>
          Bloqueaste las notificaciones de Bodegueando. Para activarlas, permítelas en la configuración del navegador.
        </p>
      )}
      {status === "off" && (
        <button
          onClick={handleEnable}
          disabled={isBusy || !signAsOwner}
          className={primaryButtonClass}
          style={primaryButtonStyle}
        >
          {isBusy ? "Activando..." : "Activar notificaciones"}
        </button>
      )}
      {status === "on" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-green-600">✓ Activadas en este dispositivo.</p>
          <button onClick={handleDisable} disabled={isBusy} className={outlineButtonClass}>
            {isBusy ? "Desactivando..." : "Desactivar"}
          </button>
        </div>
      )}
      {message && <p className={mutedTextClass}>{message}</p>}
    </section>
  );
}
