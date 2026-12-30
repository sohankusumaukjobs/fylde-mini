/**
 * PART 2 - implement this.
 *
 * Return the UK calendar date ("YYYY-MM-DD") on which an order that our
 * prescriber approved at `approvedAt` will be dispatched by the pharmacy.
 *
 * Rules:
 *  - The pharmacy dispatches Monday to Friday only.
 *  - Orders approved BEFORE 12:00 (midday) UK time on a dispatch day go out
 *    the same day. At 12:00 or later, they go out on the next dispatch day.
 *  - `closures` lists extra closed dates ("YYYY-MM-DD", UK dates), e.g. bank
 *    holidays and Christmas. A closed date is never a dispatch day.
 *  - "UK time" means Europe/London, so remember GMT in winter and BST
 *    (GMT+1) in summer. The server itself runs in UTC.
 *
 * You may not add new npm dependencies for this part.
 */

const UK_FORMATTER = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

type UkDateHour = {
  year: number;
  month: number;
  day: number;
  hour: number;
};

function getUkDateHour(instant: Date): UkDateHour {
  const parts = UK_FORMATTER.formatToParts(instant);
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    if (!part) throw new Error(`Missing "${type}" part from Europe/London formatter`);
    return Number(part.value);
  };
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
  };
}

function formatUtcDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function nextDispatchDate(
  approvedAt: Date,
  closures: string[] = [],
): string {
  if (!(approvedAt instanceof Date) || Number.isNaN(approvedAt.getTime())) {
    throw new RangeError("Invalid approvedAt date");
  }

  const closed = new Set(closures);
  const { year, month, day, hour } = getUkDateHour(approvedAt);

  // Use a UTC date cursor for pure calendar arithmetic independent of host TZ or DST day lengths.
  const cursor = new Date(Date.UTC(year, month - 1, day));
  const isDispatchDay = (d: Date): boolean => {
    const dow = d.getUTCDay(); // 0 = Sun, 6 = Sat
    if (dow === 0 || dow === 6) return false;
    return !closed.has(formatUtcDate(d));
  };

  if (!(isDispatchDay(cursor) && hour < 12)) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  while (!isDispatchDay(cursor)) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return formatUtcDate(cursor);
}
