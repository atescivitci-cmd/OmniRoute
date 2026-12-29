/**
 * Pure helpers for the opt-in "once a day at a fixed local time" model sync
 * (MODEL_SYNC_DAILY_AT / MODEL_SYNC_TIME_ZONE). No I/O, no process-local time.
 */

export type DailySchedule = { hour: number; minute: number; timeZone: string };

const DEFAULT_TIME_ZONE = "America/New_York";

/** Returns null when unset, and throws a readable error when a value is invalid. */
export function parseDailySchedule(
  dailyAt: string | undefined,
  timeZone: string | undefined
): DailySchedule | null {
  const time = dailyAt?.trim();
  if (!time) return null;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) throw new Error(`MODEL_SYNC_DAILY_AT must be HH:MM (24-hour), got "${time}"`);
  const zone = timeZone?.trim() || DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw new Error(`MODEL_SYNC_TIME_ZONE is not a known IANA time zone: "${zone}"`);
  }
  return { hour: Number(match[1]), minute: Number(match[2]), timeZone: zone };
}

/** The wall-clock time in `timeZone` at `epochMs`, expressed as if it were UTC. */
function wallClockAsUtc(epochMs: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const { type, value } of new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(epochMs)) {
    parts[type] = Number(value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/**
 * Epoch ms of the latest scheduled time that is not after `now`. Each local
 * date has exactly one: a time that occurs twice (autumn) uses the first, and a
 * time that is skipped (spring) resolves to a fixed moment within an hour of it.
 */
export function mostRecentDueTime(now: number, schedule: DailySchedule): number {
  const { hour, minute, timeZone } = schedule;
  const offsetAt = (epochMs: number) => wallClockAsUtc(epochMs, timeZone) - epochMs;
  const today = new Date(wallClockAsUtc(now, timeZone));
  const dueOn = (dayOffset: number) => {
    const wall = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() + dayOffset,
      hour,
      minute
    );
    // Two passes: the first offset may be from the other side of a clock change.
    return wall - offsetAt(wall - offsetAt(wall));
  };
  const dueToday = dueOn(0);
  return dueToday <= now ? dueToday : dueOn(-1);
}
