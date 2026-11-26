import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTempKv } from "./setup-kv";

/** web-push simulado: cada endpoint responde lo que diga `responses` (código HTTP o "ok"). */
const responses = new Map<string, number | "ok">();
const sent: string[] = [];
vi.mock("web-push", () => ({
  default: {
    setVapidDetails: vi.fn(),
    sendNotification: vi.fn(async (subscription: { endpoint: string }) => {
      sent.push(subscription.endpoint);
      const response = responses.get(subscription.endpoint) ?? "ok";
      if (response !== "ok") throw Object.assign(new Error("push failed"), { statusCode: response });
    }),
  },
}));

process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = "test-public";
process.env.VAPID_PRIVATE_KEY = "test-private";
const { addSubscription, parseSubscription, removeSubscription, sendPushToAddress } = await import("@/lib/push");

const ADDRESS = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
const device = (n: number) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: `p${n}`, auth: `a${n}` } });

describe("lib/push", () => {
  useTempKv();
  beforeEach(() => {
    responses.clear();
    sent.length = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("parseSubscription solo acepta la forma de una suscripción https", () => {
    expect(parseSubscription(device(1))).toEqual(device(1));
    expect(parseSubscription({ ...device(1), endpoint: "http://insecure" })).toBeNull();
    expect(parseSubscription({ endpoint: "https://x" })).toBeNull();
    expect(parseSubscription("nope")).toBeNull();
  });

  it("sin dispositivos no manda nada", async () => {
    expect(await sendPushToAddress(ADDRESS, { title: "t", body: "b" })).toBe(false);
    expect(sent).toEqual([]);
  });

  it("manda a todos los dispositivos de la cuenta, sin duplicar el mismo endpoint", async () => {
    await addSubscription(ADDRESS, device(1));
    await addSubscription(ADDRESS, device(2));
    await addSubscription(ADDRESS, device(1));
    expect(await sendPushToAddress(ADDRESS, { title: "t", body: "b" })).toBe(true);
    expect(sent.sort()).toEqual([device(1).endpoint, device(2).endpoint]);
  });

  it("borra las suscripciones que el servicio de push da por muertas (410)", async () => {
    await addSubscription(ADDRESS, device(1));
    await addSubscription(ADDRESS, device(2));
    responses.set(device(1).endpoint, 410);
    expect(await sendPushToAddress(ADDRESS, { title: "t", body: "b" })).toBe(true);
    sent.length = 0;
    await sendPushToAddress(ADDRESS, { title: "t", body: "b" });
    expect(sent).toEqual([device(2).endpoint]);
  });

  it("un error temporal no borra la suscripción", async () => {
    await addSubscription(ADDRESS, device(1));
    responses.set(device(1).endpoint, 500);
    expect(await sendPushToAddress(ADDRESS, { title: "t", body: "b" })).toBe(false);
    responses.clear();
    expect(await sendPushToAddress(ADDRESS, { title: "t", body: "b" })).toBe(true);
  });

  it("removeSubscription quita solo ese dispositivo", async () => {
    await addSubscription(ADDRESS, device(1));
    await addSubscription(ADDRESS, device(2));
    await removeSubscription(ADDRESS, device(1).endpoint);
    await sendPushToAddress(ADDRESS, { title: "t", body: "b" });
    expect(sent).toEqual([device(2).endpoint]);
  });

  it("dos dispositivos que se suscriben a la vez quedan los dos", async () => {
    await Promise.all([1, 2, 3].map((n) => addSubscription(ADDRESS, device(n))));
    await sendPushToAddress(ADDRESS, { title: "t", body: "b" });
    expect(sent.sort()).toEqual([1, 2, 3].map((n) => device(n).endpoint));
  });

  it("limpiar una suscripción muerta no borra otra agregada mientras tanto", async () => {
    await addSubscription(ADDRESS, device(1));
    responses.set(device(1).endpoint, 410);
    await Promise.all([sendPushToAddress(ADDRESS, { title: "t", body: "b" }), addSubscription(ADDRESS, device(2))]);
    sent.length = 0;
    await sendPushToAddress(ADDRESS, { title: "t", body: "b" });
    expect(sent).toEqual([device(2).endpoint]);
  });

  it("guarda como mucho 5 dispositivos, los más recientes", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now++);
    for (let n = 1; n <= 7; n++) await addSubscription(ADDRESS, device(n));
    await sendPushToAddress(ADDRESS, { title: "t", body: "b" });
    expect(sent.sort()).toEqual([3, 4, 5, 6, 7].map((n) => device(n).endpoint).sort());
  });
});
