// Notifications (spec 06.07.01): run lifecycle notices in, deliveries out. Engine-neutral: the
// engine adapter turns its own events into notices.
import type { LifecycleHandler, RunNotice } from "../core/engine.mts";
import { loadNotifications, resolveWebUrl, type NotificationConfig } from "./config.mts";
import { deliver } from "./deliver.mts";
import { buildPayload } from "./message.mts";

export type NotifierOptions = {
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
};

/** Sends one notification. Failures are logged, never thrown. */
export async function notify(
  config: NotificationConfig,
  notice: RunNotice,
  env: NodeJS.ProcessEnv,
  log: (message: string) => void,
): Promise<void> {
  try {
    if (!config.events.has(notice.event)) return;
    let webUrl: string | undefined;
    if (config.webUrl !== undefined) {
      try {
        webUrl = resolveWebUrl(config.webUrl, env);
      } catch (error) {
        // Sent without the link rather than not at all.
        log((error as Error).message);
      }
    }
    for (const result of await deliver(config, buildPayload(notice, undefined, webUrl), env)) {
      if (result.status === "failed") log(`Notification ${result.target} (${notice.event}) failed: ${result.detail}.`);
    }
  } catch {
    log("Notification failed unexpectedly.");
  }
}

/** The lifecycle handler of the worker; undefined when nothing is to be notified. */
export function createNotifier({ env = process.env, log = console.error }: NotifierOptions = {}): LifecycleHandler | undefined {
  let config: NotificationConfig | undefined;
  try {
    config = loadNotifications(env);
  } catch (error) {
    log((error as Error).message);
    return;
  }
  if (!config?.targets.length || !config.events.size) return;
  const settings = config;
  return { events: settings.events, handle: (notice) => notify(settings, notice, env, log) };
}
