import type { Store } from "../db/client.js";
export async function notify(
  store: Store,
  text: string,
  signal?: AbortSignal,
  card?: Record<string, unknown>,
) {
  const url =
    process.env.AGY_TASKBOARD_FEISHU_WEBHOOK ??
    store.settings().feishu_webhook_url;
  if (!url) return { skipped: true };
  const result = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      card
        ? { msg_type: "interactive", card }
        : { msg_type: "text", content: { text } },
    ),
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
      : AbortSignal.timeout(10000),
  });
  if (!result.ok) throw new Error(`Notification HTTP ${result.status}`);
  const body: any = await result.json();
  if ((body.code ?? body.StatusCode ?? 0) !== 0)
    throw new Error("Feishu notification rejected");
  return { sent: true };
}
