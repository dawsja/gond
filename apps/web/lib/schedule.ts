import { APP_CATALOG, joinNames, previewSchedule, type Routine, type RoutineTrigger } from "@gond/shared";

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function clock(hour: number, minute: number): string {
  return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
}

function numbers(field: string, min: number, max: number): number[] | null {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!range) return null;
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (from < min || to > max || from > to) return null;
    for (let n = from; n <= to; n += 1) out.add(max === 7 && n === 7 ? 0 : n);
  }
  return [...out].sort((a, b) => a - b);
}

function days(field: string): string | null {
  if (field === "*") return "Every day";
  const picked = numbers(field, 0, 7);
  if (!picked) return null;
  const key = picked.join(",");
  if (key === "1,2,3,4,5") return "Weekdays";
  if (key === "0,6") return "Weekends";
  if (key === "0,1,2,3,4,5,6") return "Every day";
  return picked.length === 1 ? `Every ${DAYS[picked[0]!]}` : joinNames(picked.map((d) => `${DAYS[d]}s`));
}

export const FREQUENCIES = [
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekends", label: "Weekends" },
  { value: "weekly", label: "Specific days" },
  { value: "monthly", label: "Monthly" },
  { value: "hourly", label: "Every hour" },
  { value: "halfHour", label: "Every 30 minutes" },
  { value: "quarterHour", label: "Every 15 minutes" },
  { value: "custom", label: "Custom schedule" },
] as const;

export type Schedule = {
  frequency: (typeof FREQUENCIES)[number]["value"] | "once";
  time: string;
  weekdays: string[];
  day: string;
  date: string;
  custom: string;
};

export function scheduleDate(date: Date, timezone: string): string {
  return date.toLocaleDateString("sv-SE", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
}

export function editSchedule({ cron, once, timezone }: Pick<Routine, "cron" | "once" | "timezone">): Schedule {
  const schedule: Schedule = { frequency: "custom", custom: cron, time: "09:00", weekdays: ["1"], day: "1", date: "" };
  if (once) {
    const next = previewSchedule(cron, timezone);
    if (!next) return schedule;
    schedule.frequency = "once";
    schedule.date = scheduleDate(next, timezone);
    schedule.time = next.toLocaleTimeString("en-GB", { timeZone: timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return schedule;
  }
  if (cron === "0 * * * *") schedule.frequency = "hourly";
  if (cron === "*/30 * * * *") schedule.frequency = "halfHour";
  if (cron === "*/15 * * * *") schedule.frequency = "quarterHour";
  const match = /^(\d+) (\d+) (\*|\d+) \* (\S+)$/.exec(cron);
  if (!match) return schedule;
  const [, minute, hour, day, dow] = match;
  schedule.time = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
  if (day !== "*" && dow === "*") {
    schedule.frequency = "monthly";
    schedule.day = day;
  } else if (day === "*") {
    const picked = numbers(dow, 0, 7);
    if (dow === "*") schedule.frequency = "daily";
    else if (picked) {
      schedule.weekdays = picked.map(String);
      schedule.frequency = picked.join() === "1,2,3,4,5" ? "weekdays" : picked.join() === "0,6" ? "weekends" : "weekly";
    }
  }
  return schedule;
}

export function scheduleCron(schedule: Schedule): string {
  const { frequency, time, weekdays, day, date, custom } = schedule;
  if (frequency === "custom") return custom.trim();
  if (frequency === "hourly") return "0 * * * *";
  if (frequency === "halfHour") return "*/30 * * * *";
  if (frequency === "quarterHour") return "*/15 * * * *";
  if (!time) return "";
  const [hour, minute] = time.split(":").map(Number);
  if (frequency === "once") {
    const [, month, dateOfMonth] = date.split("-").map(Number);
    return `${minute} ${hour} ${dateOfMonth} ${month} *`;
  }
  if (frequency === "monthly") return `${minute} ${hour} ${day} * *`;
  const dow = frequency === "weekly" ? [...weekdays].sort().join() : frequency === "weekdays" ? "1-5" : frequency === "weekends" ? "0,6" : "*";
  return `${minute} ${hour} * * ${dow}`;
}

export function describeSchedule(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return "On a custom schedule";
  const [min, hour, dom, month, dow] = parts as [string, string, string, string, string];
  if (month !== "*") return "On a custom schedule";

  const every = /^\*\/(\d+)$/.exec(min);
  if (every && hour === "*" && dom === "*" && dow === "*") return Number(every[1]) === 1 ? "Every minute" : `Every ${Number(every[1])} minutes`;
  if (/^\d+$/.test(min) && hour === "*" && dom === "*" && dow === "*") return Number(min) === 0 ? "Every hour" : `Every hour at ${Number(min)} past`;
  const everyHours = /^\*\/(\d+)$/.exec(hour);
  if (/^\d+$/.test(min) && everyHours && dom === "*" && dow === "*") return `Every ${Number(everyHours[1])} hours`;

  const minute = /^\d+$/.test(min) ? Number(min) : null;
  const hours = numbers(hour, 0, 23);
  if (minute === null || minute > 59 || !hours) return "On a custom schedule";
  const at = `at ${joinNames(hours.map((h) => clock(h, minute)))}`;

  if (dom === "*") {
    const on = days(dow);
    return on ? `${on} ${at}` : "On a custom schedule";
  }
  const dates = numbers(dom, 1, 31);
  if (dates && dow === "*") return `Monthly on the ${joinNames(dates.map(ordinal))} ${at}`;
  return "On a custom schedule";
}

export function describeTrigger(trigger: RoutineTrigger): string {
  const app = APP_CATALOG.find((entry) => entry.toolkit === trigger.toolkit)?.name ?? trigger.toolkit.charAt(0).toUpperCase() + trigger.toolkit.slice(1);
  return `Each time “${trigger.name}” happens in ${app}`;
}

export function describeRoutine(routine: { cron: string; once: boolean; nextRunAt: string | null; trigger?: RoutineTrigger | null }): string {
  if (routine.trigger) return describeTrigger(routine.trigger);
  if (!routine.once) return describeSchedule(routine.cron);
  return routine.nextRunAt ? `Once, ${new Date(routine.nextRunAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : "Once";
}
