// Failure classification, ported from v2 lib/model-profiles.js (fallbackReason).
// Feed it diagnostics only (stderr, SDK error and result-error fields), never the model's prose.
import { HarnessError, type FailureClassification } from "./contract.mts";

export type ClassifyHints = {
  /** Structured error code, e.g. the Claude Agent SDK's SDKAssistantMessageError. */
  code?: string;
  /** Structured reset time, e.g. from rate_limit_info.resetsAt (epoch seconds). Wins over the text. */
  resetAt?: Date;
  now?: Date;
};

export type Classification = { classification: FailureClassification; resetAt?: Date };

const CODES: Record<string, FailureClassification> = {
  billing_error: "quota",
  rate_limit: "rate_limit",
  model_not_found: "model_unavailable",
  authentication_failed: "not_signed_in",
  oauth_org_not_allowed: "not_signed_in",
};

// Order matters: the first match wins, as in v2.
const PATTERNS: [FailureClassification, RegExp[]][] = [
  ["quota", [
    /\b(insufficient_quota|quota_exceeded|usage_limit_reached)\b|quota (?:is )?(?:exceeded|exhausted)/i,
    /(?:usage|credit|spending) limit (?:has been )?(?:reached|exceeded)|out of (?:credits|quota)/i,
    // Subscription limits of Claude Code and Codex.
    /\bhit your (?:(?:usage|session|weekly|daily|monthly|5-hour|Opus|Sonnet|Fable) )*limit\b/i,
    /credit balance is too low/i,
  ]],
  ["rate_limit", [/\brate_limit(?:_exceeded|_error)?\b|too many requests|rate limit(?:ed| exceeded| reached)/i]],
  ["model_unavailable", [
    /\bmodel_not_found\b|(?:unknown|unavailable|unsupported) model/i,
    /model[^\n]{0,100}(?:not found|not available|not supported|does not exist)/i,
    /issue with the selected model/i,
  ]],
  ["not_signed_in", [
    // Claude Code
    /please run \/login|\bauthentication_(?:failed|error)\b|invalid api key|oauth (?:access )?token (?:has )?(?:expired|been revoked|was revoked)/i,
    // Codex
    /\bnot logged in\b|run `?codex login|access token could not be refreshed|unexpected status 401 unauthorized/i,
  ]],
];

export function classifyFailure(diagnostic: string, hints: ClassifyHints = {}): Classification {
  const byCode = hints.code && Object.hasOwn(CODES, hints.code) ? CODES[hints.code] : undefined;
  const byText = PATTERNS.find(([, patterns]) => patterns.some((p) => p.test(diagnostic)))?.[0];
  // Claude reports an exhausted subscription with the rate_limit code: the text is more precise.
  const classification = byCode === "rate_limit" && byText === "quota" ? byText : (byCode ?? byText ?? "unknown");
  if (classification !== "quota" && classification !== "rate_limit") return { classification };
  const resetAt = hints.resetAt ?? extractResetTime(diagnostic, hints.now);
  return resetAt ? { classification, resetAt } : { classification };
}

/** Turns anything thrown by a provider into a HarnessError. An aborted signal means "cancelled". */
export function toHarnessError(
  error: unknown,
  context: ClassifyHints & { harness?: string; signal?: AbortSignal; diagnostic?: string } = {},
): HarnessError {
  const { harness, signal } = context;
  if (signal?.aborted) {
    return new HarnessError("cancelled", "Harness run cancelled", { harness, cause: error });
  }
  if (error instanceof HarnessError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const diagnostic = (context.diagnostic ? `${message}\n${context.diagnostic}` : message).slice(-8192);
  const { classification, resetAt } = classifyFailure(diagnostic, context);
  return new HarnessError(classification, message, { harness, diagnostic, resetAt, cause: error });
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
const DURATION_PART = String.raw`\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|ms|[dhms])(?![a-z])`;
const RELATIVE = new RegExp(
  String.raw`\b(?:try again|retry|resets?)\s+(?:in|after)\s+((?:${DURATION_PART}(?:\s*(?:,|and)?\s*)?)+)`,
  "i",
);
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ABSOLUTE = new RegExp(
  String.raw`\b(?:try again at|retry at|resets(?: at| on)?)\s+` +
    String.raw`(?:(${MONTHS.join("|")})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+)?` +
    String.raw`(\d{1,2})(?::(\d{2}))?(?:\s*([ap])\.?m\b\.?)?` +
    String.raw`(?:\s*\(([A-Za-z_]+(?:/[A-Za-z0-9_+-]+)*)\)|\s+([A-Z]{2,5})\b)?`,
  "i",
);

/** Reset time stated in a limit message, or undefined when absent or ambiguous. */
export function extractResetTime(text: string, now: Date = new Date()): Date | undefined {
  const epoch = /limit reached\|(\d{10})\b/i.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000);

  const iso = /\b(?:try again|retry|resets?)(?: at| on)?\s+(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))/i.exec(text);
  if (iso) return valid(new Date(iso[1]!));

  const relative = RELATIVE.exec(text);
  if (relative) {
    let ms = 0;
    for (const [, amount, unit] of relative[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
      const u = unit!.toLowerCase();
      ms += Number(amount) * (u === "ms" ? 1 : UNIT_MS[u[0]!]!);
    }
    return new Date(now.getTime() + ms);
  }

  const absolute = ABSOLUTE.exec(text);
  if (!absolute) return undefined;
  const [, monthName, day, year, hourText, minuteText, meridiem, zone, abbreviation] = absolute;
  // A bare number is not a time, and zone abbreviations such as "CST" are ambiguous.
  if ((!meridiem && !minuteText) || (abbreviation && !/^(UTC|GMT)$/.test(abbreviation))) return undefined;
  let hour = Number(hourText);
  const minute = Number(minuteText ?? 0);
  if (meridiem ? hour < 1 || hour > 12 : hour > 23) return undefined;
  if (minute > 59) return undefined;
  if (meridiem) hour = (hour % 12) + (meridiem.toLowerCase() === "p" ? 12 : 0);
  const timeZone = zone ?? (abbreviation ? "UTC" : undefined);

  // Wall-clock calculations use a UTC Date as a calendar holding the zone's local fields.
  let today: Date;
  try {
    today = wallClock(now, timeZone);
  } catch {
    return undefined; // unknown time zone
  }
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : today.getUTCMonth();
  const wall = new Date(Date.UTC(
    year ? Number(year) : today.getUTCFullYear(), month, day ? Number(day) : today.getUTCDate(), hour, minute,
  ));
  // Without a full date, the reset is the next such moment.
  if (!year && wall.getTime() <= today.getTime()) {
    if (monthName) wall.setUTCFullYear(wall.getUTCFullYear() + 1);
    else wall.setUTCDate(wall.getUTCDate() + 1);
  }
  // Two passes settle the zone offset around daylight saving changes.
  let instant = wall.getTime();
  for (let i = 0; i < 2; i++) instant += wall.getTime() - wallClock(new Date(instant), timeZone).getTime();
  return valid(new Date(instant));
}

const valid = (date: Date): Date | undefined => (Number.isNaN(date.getTime()) ? undefined : date);

/** Local date and time of an instant in a zone (the system zone by default), stored as UTC fields. */
function wallClock(instant: Date, timeZone?: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
  }).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)!.value);
  return new Date(Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")));
}
