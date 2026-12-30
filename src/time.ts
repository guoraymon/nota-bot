const WEEKDAY_MAP: Record<string, string> = {
  Sun: "周日",
  Mon: "周一",
  Tue: "周二",
  Wed: "周三",
  Thu: "周四",
  Fri: "周五",
  Sat: "周六",
};

export function getLocalTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
}

export function formatLocalDateTime(now = new Date(), timeZone = getLocalTimeZone()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? "";

  const year = get("year");
  const month = get("month");
  const day = get("day");
  const cnWeekday = WEEKDAY_MAP[get("weekday")] ?? get("weekday");
  const rawHour = get("hour");
  const hour = rawHour === "24" ? "00" : rawHour;
  const minute = get("minute");

  return `${year}-${month}-${day} ${cnWeekday} ${hour}:${minute}`;
}

export function formatTimestampPrefix(now = new Date(), timeZone = getLocalTimeZone()): string {
  return `[${formatLocalDateTime(now, timeZone)}]`;
}

export function formatCurrentTimeLine(now = new Date(), timeZone = getLocalTimeZone()): string {
  return `[当前时间: ${formatLocalDateTime(now, timeZone)} ${timeZone}]`;
}
