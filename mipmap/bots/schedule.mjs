export const MIN_INTERVAL_MS = 60_000;
export const FIXED_TIME_GRACE_MS = 10 * 60_000;

const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const YEAR_0000 = Date.parse("0000-01-01T00:00:00Z");
const YEAR_10000 = Date.parse("+010000-01-01T00:00:00Z");
const TIME_OF_DAY = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const formatterCache = new Map();

function getFormatter(timeZone) {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (formatterCache.size > 64) formatterCache.clear();
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.length === 0 || timeZone.length > 128) return false;
  if (/[\p{Cc}\p{Cs}]/u.test(timeZone)) return false;
  try {
    getFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function isIsoWithOffset(value) {
  if (typeof value !== "string") return false;
  const match = ISO_WITH_OFFSET.exec(value);
  const time = Date.parse(value);
  if (!match || !(time >= YEAR_0000 && time < YEAR_10000)) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
}

export function parseTimeOfDay(value) {
  if (typeof value !== "string") return null;
  const match = TIME_OF_DAY.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function zonedParts(epochMs, timeZone) {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochMs));
  const out = {};
  for (const part of parts) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

function zoneOffsetMs(epochMs, timeZone) {
  const floored = Math.floor(epochMs / 1000) * 1000;
  const p = zonedParts(floored, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - floored;
}

function matchesWallClock(epochMs, year, month, day, hour, minute, timeZone) {
  const p = zonedParts(epochMs, timeZone);
  return (
    p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute
  );
}

/**
 * Resolves a local calendar wall-clock time in an IANA time zone to UTC epoch ms.
 * On fall-back DST repeated hours, picks the earlier occurrence so the slot runs once.
 * On spring-forward gaps, advances past the gap using the pre-transition offset.
 */
export function resolveLocalWallTimeMs(year, month, day, hour, minute, timeZone) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Anchor probes around the approximate local instant so DST transitions are bracketed
  // identically for positive and negative UTC offsets in both hemispheres.
  const approx = targetUtc - zoneOffsetMs(targetUtc, timeZone);
  const probeOffsets = new Set();
  for (const deltaHours of [-12, -3, -1, 0, 1, 3, 12]) {
    probeOffsets.add(zoneOffsetMs(approx + deltaHours * 3600_000, timeZone));
  }
  const exact = [];
  const seenExact = new Set();
  for (const offset of probeOffsets) {
    const candidate = targetUtc - offset;
    if (matchesWallClock(candidate, year, month, day, hour, minute, timeZone)) {
      if (!seenExact.has(candidate)) {
        seenExact.add(candidate);
        exact.push(candidate);
      }
    } else {
      const refined = targetUtc - zoneOffsetMs(candidate, timeZone);
      if (matchesWallClock(refined, year, month, day, hour, minute, timeZone)) {
        if (!seenExact.has(refined)) {
          seenExact.add(refined);
          exact.push(refined);
        }
      }
    }
  }
  if (exact.length > 0) {
    exact.sort((a, b) => a - b);
    return exact[0];
  }
  // Spring-forward nonexistent local wall time: shift forward by the transition gap
  // using the pre-transition offset, matching native Effect DateTime / Schedule.ts.
  const preOffset = zoneOffsetMs(approx - 6 * 3600_000, timeZone);
  return targetUtc - preOffset;
}

export function effectiveIntervalMs(everyMs) {
  return Math.max(everyMs, MIN_INTERVAL_MS);
}

export function nextScheduledRunMs(schedule, timeZone, fromMs) {
  if (!schedule || typeof schedule !== "object") return null;
  if (schedule.type === "webhook") return null;
  if (schedule.type === "once") {
    if (!isIsoWithOffset(schedule.runAt)) return null;
    const runAt = Date.parse(schedule.runAt);
    return runAt > fromMs ? runAt : null;
  }
  if (schedule.type === "interval") {
    if (!Number.isSafeInteger(schedule.everyMs) || schedule.everyMs <= 0) return null;
    return fromMs + effectiveIntervalMs(schedule.everyMs);
  }
  if (schedule.type !== "fixed_time") return null;
  if (!isValidTimeZone(timeZone)) return null;
  const time = parseTimeOfDay(schedule.timeOfDay);
  if (!time) return null;
  const weekdays =
    Array.isArray(schedule.weekdays) && schedule.weekdays.length > 0
      ? new Set(schedule.weekdays)
      : null;

  const startLocal = zonedParts(fromMs, timeZone);
  let best = null;
  for (let offset = -1; offset <= 8; offset += 1) {
    const civilDate = new Date(
      Date.UTC(startLocal.year, startLocal.month - 1, startLocal.day + offset),
    );
    const weekDay = civilDate.getUTCDay();
    if (weekdays !== null && !weekdays.has(weekDay)) continue;
    const candidate = resolveLocalWallTimeMs(
      civilDate.getUTCFullYear(),
      civilDate.getUTCMonth() + 1,
      civilDate.getUTCDate(),
      time.hour,
      time.minute,
      timeZone,
    );
    if (candidate <= fromMs) continue;
    if (best === null || candidate < best) best = candidate;
  }
  return best;
}

function weekdayKey(weekdays) {
  const unique = [...new Set(Array.isArray(weekdays) ? weekdays : [])].sort((a, b) => a - b);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

export function canonicalScheduleFingerprint(schedule, timeZone) {
  if (!schedule || typeof schedule !== "object") return null;
  if (schedule.type === "interval") {
    return JSON.stringify({
      type: "interval",
      everyMs: effectiveIntervalMs(schedule.everyMs),
    });
  }
  if (schedule.type === "once") {
    return JSON.stringify({
      type: "once",
      runAt: Date.parse(schedule.runAt),
    });
  }
  if (schedule.type === "fixed_time") {
    const parsed = parseTimeOfDay(schedule.timeOfDay);
    if (!parsed) return null;
    return JSON.stringify({
      type: "fixed_time",
      timeZone,
      hour: parsed.hour,
      minute: parsed.minute,
      weekdays: weekdayKey(schedule.weekdays),
    });
  }
  if (schedule.type === "event") {
    return JSON.stringify({
      type: "event",
      event: schedule.event,
      ref: schedule.ref ?? "HEAD",
      cooldownSeconds: schedule.cooldownSeconds ?? 1800,
      delaySeconds: schedule.delaySeconds ?? 0,
    });
  }
  if (schedule.type === "webhook") {
    const signature =
      schedule.signature != null
        ? {
            header: schedule.signature.header.trim().toLowerCase(),
            encoding: schedule.signature.encoding,
            prefix: schedule.signature.prefix,
          }
        : null;
    const dedupe =
      schedule.dedupe != null
        ? {
            replayKey: schedule.dedupe.replayKey ?? null,
            coalesceKey: schedule.dedupe.coalesceKey ?? null,
            coalesceWindowSeconds: schedule.dedupe.coalesceWindowSeconds ?? null,
          }
        : null;
    const filters = Array.isArray(schedule.filters)
      ? schedule.filters.map((filter) =>
          filter.op === "exists"
            ? { path: filter.path, op: filter.op }
            : filter.op === "in"
              ? { path: filter.path, op: filter.op, value: [...filter.value] }
              : { path: filter.path, op: filter.op, value: filter.value },
        )
      : [];
    return JSON.stringify({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: schedule.maxDeliveryAgeMinutes ?? null,
      dedupe,
      filters,
    });
  }
  return null;
}

export function isSameSchedule(a, tzA, b, tzB) {
  const fpA = canonicalScheduleFingerprint(a, tzA);
  const fpB = canonicalScheduleFingerprint(b, tzB);
  return fpA !== null && fpA === fpB;
}

const VALID_FILTER_OPS = new Set(["equals", "notEquals", "startsWith", "in", "exists"]);
const FILTER_PATH = /^(body|headers|query)(\.|$)/;
const DEDUPE_PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
export const MAX_DEDUPE_PLACEHOLDERS = 16;
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/;
const FORBIDDEN_SIGNATURE_HEADERS = new Set([
  "api-key",
  "authorization",
  "cookie",
  "proxy-authorization",
  "referer",
  "referrer",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

function isValidDedupeTemplate(template) {
  if (typeof template !== "string" || template.length === 0 || template.length > 512) return false;
  const matches = [...template.matchAll(DEDUPE_PLACEHOLDER)];
  if (matches.length === 0 || matches.length > MAX_DEDUPE_PLACEHOLDERS) return false;
  let wholePayloadCount = 0;
  for (const [, expression] of matches) {
    const trimmed = expression.trim();
    if (!/^(?:(?:body|headers|query)(?:\.\s*[^.\s][^.]*)*|request)$/.test(trimmed)) return false;
    if (trimmed === "body" || trimmed === "request") {
      wholePayloadCount += 1;
      if (wholePayloadCount > 1) return false;
    }
  }
  const remainder = template.replace(DEDUPE_PLACEHOLDER, "");
  return !remainder.includes("{{") && !remainder.includes("}}");
}

export function validateSchedule(schedule) {
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) return false;
  if (schedule.type === "event") {
    const allowed = new Set(["type", "event", "ref", "cooldownSeconds", "delaySeconds"]);
    const seconds = (n, min) =>
      n === undefined || (Number.isSafeInteger(n) && n >= min && n <= 86400);
    return (
      Object.keys(schedule).every((key) => allowed.has(key)) &&
      ["host.disk.low", "git.remote_ref.updated"].includes(schedule.event) &&
      (schedule.ref === undefined ||
        (typeof schedule.ref === "string" &&
          schedule.ref.trim() !== "" &&
          schedule.ref.length <= 1024 &&
          !/[\p{Cc}\p{Cs}]/u.test(schedule.ref))) &&
      seconds(schedule.cooldownSeconds, 60) &&
      seconds(schedule.delaySeconds, 0)
    );
  }
  if (schedule.type === "interval") {
    const keys = Object.keys(schedule);
    return (
      keys.every((k) => k === "type" || k === "everyMs") &&
      Number.isSafeInteger(schedule.everyMs) &&
      schedule.everyMs >= MIN_INTERVAL_MS &&
      schedule.everyMs <= 366 * 24 * 60 * 60_000
    );
  }
  if (schedule.type === "once") {
    const keys = Object.keys(schedule);
    return keys.every((k) => k === "type" || k === "runAt") && isIsoWithOffset(schedule.runAt);
  }
  if (schedule.type === "fixed_time") {
    const keys = Object.keys(schedule);
    if (!keys.every((k) => k === "type" || k === "timeOfDay" || k === "weekdays")) return false;
    if (!parseTimeOfDay(schedule.timeOfDay)) return false;
    if (schedule.weekdays !== undefined) {
      if (
        !Array.isArray(schedule.weekdays) ||
        schedule.weekdays.length > 7 ||
        !schedule.weekdays.every((d) => Number.isSafeInteger(d) && d >= 0 && d <= 6)
      )
        return false;
    }
    return true;
  }
  if (schedule.type === "webhook") {
    const allowed = new Set(["type", "signature", "maxDeliveryAgeMinutes", "dedupe", "filters"]);
    if (!Object.keys(schedule).every((k) => allowed.has(k))) return false;
    if (schedule.signature !== null && schedule.signature !== undefined) {
      const sig = schedule.signature;
      const normalizedHeader =
        typeof sig?.header === "string" ? sig.header.trim().toLowerCase() : "";
      if (
        typeof sig !== "object" ||
        Array.isArray(sig) ||
        !Object.keys(sig).every((k) => k === "header" || k === "encoding" || k === "prefix") ||
        typeof sig.header !== "string" ||
        !HEADER_TOKEN_RE.test(sig.header.trim()) ||
        FORBIDDEN_SIGNATURE_HEADERS.has(normalizedHeader) ||
        normalizedHeader.startsWith("x-t3-relay-") ||
        (sig.encoding !== "hex" && sig.encoding !== "base64") ||
        typeof sig.prefix !== "string" ||
        sig.prefix.length > 64
      )
        return false;
    }
    if (schedule.maxDeliveryAgeMinutes !== null && schedule.maxDeliveryAgeMinutes !== undefined) {
      if (
        !Number.isSafeInteger(schedule.maxDeliveryAgeMinutes) ||
        schedule.maxDeliveryAgeMinutes < 1 ||
        schedule.maxDeliveryAgeMinutes > 24 * 60
      )
        return false;
    }
    if (schedule.dedupe !== undefined) {
      const d = schedule.dedupe;
      if (!d || typeof d !== "object" || Array.isArray(d)) return false;
      if (
        !Object.keys(d).every(
          (k) => k === "replayKey" || k === "coalesceKey" || k === "coalesceWindowSeconds",
        )
      )
        return false;
      if (d.replayKey !== undefined && !isValidDedupeTemplate(d.replayKey)) return false;
      if (d.coalesceKey !== undefined && !isValidDedupeTemplate(d.coalesceKey)) return false;
      if (
        d.coalesceWindowSeconds !== undefined &&
        (!Number.isSafeInteger(d.coalesceWindowSeconds) ||
          d.coalesceWindowSeconds < 10 ||
          d.coalesceWindowSeconds > 3600)
      )
        return false;
    }
    if (schedule.filters !== undefined) {
      if (!Array.isArray(schedule.filters) || schedule.filters.length > 16) return false;
      for (const filter of schedule.filters) {
        if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
        if (
          typeof filter.path !== "string" ||
          filter.path.length > 256 ||
          /[\p{Cc}\p{Cs}]/u.test(filter.path) ||
          !FILTER_PATH.test(filter.path)
        )
          return false;
        if (!VALID_FILTER_OPS.has(filter.op)) return false;
        if (filter.op === "exists") {
          if (Object.keys(filter).some((k) => k !== "path" && k !== "op")) return false;
        } else if (filter.op === "in") {
          if (
            !Array.isArray(filter.value) ||
            filter.value.length === 0 ||
            filter.value.length > 64 ||
            !filter.value.every((v) => typeof v === "string" && v.length > 0 && v.length <= 256)
          )
            return false;
        } else if (typeof filter.value !== "string" || filter.value.length > 512) {
          return false;
        }
      }
    }
    return true;
  }
  return false;
}
