// `notifications:` of the v2 config.yaml (lib/notifications.js): same file, same targets.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { configDir } from "../paths.mts";
import { parseDuration } from "../workflow/limits.mts";

const validRemind = (value: string): boolean => {
  try {
    return parseDuration(value) >= 5 * 60_000;
  } catch {
    return false;
  }
};

import type { RunNoticeEvent } from "../core/engine.mts";

export type NotificationEvent = RunNoticeEvent;

export type TargetType = "webhook" | "ntfy" | "discord" | "pushover";

export type Target = {
  name: string;
  type: TargetType;
  url?: string;
  headers?: Record<string, string>;
  token?: string;
  user?: string;
};

export type ResolvedTarget = Target & { url: string; headers: Record<string, string> };

export type NotificationConfig = {
  events: Set<NotificationEvent>;
  timeoutMs: number;
  targets: Target[];
  /** Interval of reminders of unanswered approvals and questions ("4h"); none when absent. */
  remind?: string;
  /** Address of the aio web view as seen from where notifications are read (a tailnet name); may hold ${ENV}. */
  webUrl?: string;
};

/**
 * Configured name to v3 events. v2 names keep working: a v2 pause was a run needing its human,
 * whether for a decision or after a failure. v3 runs are never "resumed" as a whole.
 */
const EVENT_NAMES: Record<string, NotificationEvent[]> = {
  started: ["started"],
  resumed: [],
  paused: ["approval_required", "failed"],
  completed: ["completed"],
  failed: ["failed"],
  approval_required: ["approval_required"],
  cancelled: ["cancelled"],
};
const DEFAULT_EVENTS = ["paused", "completed"];
const TYPES: string[] = ["webhook", "ntfy", "discord", "pushover"] satisfies TargetType[];

export const configFile = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), "config.yaml");

const mapping = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

/** Throws messages that never quote the configuration. */
export function parseNotifications(config: unknown): NotificationConfig | undefined {
  if (config === undefined) return;
  const requireValue: (ok: unknown, message: string) => asserts ok = (ok, message) => {
    if (!ok) throw new Error(`Notifications: ${message}`);
  };
  const fields: (value: unknown, allowed: string[]) => asserts value is Record<string, unknown> = (value, allowed) => {
    requireValue(mapping(value), "expected a mapping.");
    requireValue(Object.keys(value).every((key) => allowed.includes(key)), "unknown configuration field.");
  };
  fields(config, ["events", "timeoutMs", "targets", "webUrl", "remind"]);
  const { events = DEFAULT_EVENTS, timeoutMs = 3000, targets, webUrl, remind } = config;
  requireValue(remind === undefined || (text(remind) && validRemind(remind)), "remind must be a duration of at least 5m, such as 4h.");
  requireValue(webUrl === undefined || text(webUrl), "webUrl must be an address.");
  requireValue(Array.isArray(events) && events.every((event) => typeof event === "string" && Object.hasOwn(EVENT_NAMES, event)), "invalid events.");
  requireValue(Number.isInteger(timeoutMs) && (timeoutMs as number) >= 100 && (timeoutMs as number) <= 10000, "timeoutMs must be between 100 and 10000.");
  requireValue(Array.isArray(targets) && targets.length <= 10, "targets must be an array of at most ten destinations.");
  const names = new Set<string>();
  for (const target of targets as unknown[]) {
    fields(target, ["name", "type", "url", "headers", "token", "user"]);
    const { name, type, url, headers, token, user } = target;
    requireValue(text(name) && /^[a-zA-Z0-9_-]{1,64}$/.test(name) && !names.has(name), "destination names must be unique identifiers.");
    names.add(name);
    requireValue(typeof type === "string" && TYPES.includes(type), "invalid destination type.");
    requireValue(url === undefined ? type === "pushover" : text(url), "destination needs a URL.");
    if (headers !== undefined) requireValue(mapping(headers) && Object.values(headers).every((value) => typeof value === "string"), "invalid headers.");
    if (type === "pushover") requireValue(text(token) && text(user), "Pushover needs token and user.");
    else requireValue(token === undefined && user === undefined, "token and user are Pushover fields.");
  }
  return {
    events: new Set((events as string[]).flatMap((event) => EVENT_NAMES[event]!)),
    timeoutMs: timeoutMs as number,
    targets: targets as Target[],
    ...(webUrl !== undefined && { webUrl: webUrl as string }),
    ...(remind !== undefined && { remind: remind as string }),
  };
}

/** Undefined without a configuration file or a `notifications` key. */
export function loadNotifications(env: NodeJS.ProcessEnv = process.env): NotificationConfig | undefined {
  let source: string;
  try {
    source = readFileSync(configFile(env), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("Notifications: cannot read config.yaml.");
  }
  let config: unknown;
  try {
    config = parse(source);
  } catch {
    // The parser quotes the file, which may hold secrets.
    throw new Error("Notifications: config.yaml is not valid YAML.");
  }
  return parseNotifications((config as { notifications?: unknown } | null)?.notifications);
}

const expandWith = (env: NodeJS.ProcessEnv) => (value: string) =>
  value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
    const found = env[key];
    if (!found) throw new Error("Missing notification environment variable.");
    return found;
  });

/** The web view address with ${ENV} replaced, without a trailing slash; throws a message without it. */
export function resolveWebUrl(webUrl: string, env: NodeJS.ProcessEnv): string {
  const url = new URL(expandWith(env)(webUrl));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Notifications: webUrl must be an http(s) address without credentials, query or fragment.");
  }
  return url.href.replace(/\/+$/, "");
}

/** Replaces ${ENV} references and checks the URL. */
export function resolveTarget(target: Target, env: NodeJS.ProcessEnv): ResolvedTarget {
  const expand = expandWith(env);
  const url = new URL(expand(target.url ?? "https://api.pushover.net/1/messages.json"));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid notification URL.");
  if (target.type === "discord") url.searchParams.set("wait", "true");
  return {
    ...target,
    url: url.href,
    headers: Object.fromEntries(Object.entries(target.headers ?? {}).map(([key, value]) => [key, expand(value)])),
    ...(target.token !== undefined && { token: expand(target.token), user: expand(target.user!) }),
  };
}
