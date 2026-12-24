// Delivery of one payload (port of lib/notifications.js): bounded, no retry, never throws.
// Failure details contain neither URLs, credentials nor service responses.
import { resolveTarget, type NotificationConfig, type ResolvedTarget } from "./config.mts";
import type { Payload } from "./message.mts";

export type Delivery = { target: string; status: "accepted" | "failed"; detail?: string };

function requestInit(target: ResolvedTarget, payload: Payload): RequestInit {
  const headers = { ...target.headers };
  const setType = (value: string) => {
    // A caller's authorization headers are preserved; adapter encoding is fixed.
    for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-type") delete headers[key];
    headers["Content-Type"] = value;
  };
  let body: string;
  if (target.type === "ntfy") {
    setType("text/plain; charset=utf-8");
    headers.Title = payload.title;
    // Tapping the notification opens the run.
    if (payload.url) headers.Click = payload.url;
    body = payload.message;
  } else if (target.type === "pushover") {
    setType("application/x-www-form-urlencoded");
    body = new URLSearchParams({
      token: target.token!,
      user: target.user!,
      title: payload.title,
      message: payload.message,
      ...(payload.url && { url: payload.url, url_title: "Open in aio" }),
    }).toString();
  } else {
    setType("application/json");
    body = JSON.stringify(
      target.type === "discord" ? { content: `${payload.title}\n${payload.message}`, allowed_mentions: { parse: [] } } : payload,
    );
  }
  return { method: "POST", headers, body, redirect: "error" };
}

/** Undefined when accepted, otherwise why not. */
async function send(target: ResolvedTarget, payload: Payload, timeoutMs: number): Promise<string | undefined> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(target.url, { ...requestInit(target, payload), signal });
    if (!response.ok || target.type !== "pushover") {
      await response.body?.cancel();
      return response.ok ? undefined : `HTTP ${response.status}`;
    }
    // Pushover has an application-level status, separate from HTTP acceptance.
    let raw = "";
    for await (const chunk of response.body ?? []) {
      raw += Buffer.from(chunk).toString("utf8");
      if (raw.length > 16384) throw new Error("Oversized response.");
    }
    return JSON.parse(raw).status === 1 ? undefined : "rejected by the service";
  } catch {
    return signal.aborted ? "request timed out" : "request rejected or network unavailable";
  }
}

/** Sends to every target in parallel. */
export function deliver(config: NotificationConfig, payload: Payload, env: NodeJS.ProcessEnv = process.env): Promise<Delivery[]> {
  return Promise.all(
    config.targets.map(async (target): Promise<Delivery> => {
      let resolved: ResolvedTarget;
      try {
        resolved = resolveTarget(target, env);
      } catch {
        return { target: target.name, status: "failed", detail: "check URL, credentials and environment variables" };
      }
      const detail = await send(resolved, payload, config.timeoutMs);
      return detail ? { target: target.name, status: "failed", detail } : { target: target.name, status: "accepted" };
    }),
  );
}
