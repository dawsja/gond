export type TrustFactsInput = {
  now: Date | string;
  timezone?: string;
  ownerTexts: readonly string[];
  args: Record<string, unknown>;
  referenceTimes?: readonly { field: Array<string | number>; value: string }[];
};

export type TrustFactsOutput = {
  serverDateFacts: {
    note: string;
    now: ReturnType<typeof local>;
    arguments: object[];
    references: object[];
    comparisons: object[];
    monthEnds: Record<string, { date: string; dateText: string }>;
  };
  serverNumberFacts: {
    note: string;
    sums: object[];
  };
  serverTextClauses: Array<{ field: string; clauses: string[] }>;
};

const supportedZones = ["UTC", ...Intl.supportedValuesOf("timeZone")];
const formatters = new Map<string, Intl.DateTimeFormat>();
const dateTextFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" });
const weekdayFormat = new Intl.DateTimeFormat("en", { weekday: "long", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("en", { month: "long", timeZone: "UTC" });

const isoDate = (value: Date) => value.toISOString().slice(0, 10);

const normalizeWords = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ");

export function trustTimeZone(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

function calendar(text: string) {
  const value = new Date(`${text}T12:00:00Z`);
  const end = new Date(value);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  const nextEnd = new Date(value);
  nextEnd.setUTCMonth(nextEnd.getUTCMonth() + 2, 0);
  const tomorrow = new Date(value.getTime() + 86_400_000);
  return {
    date: text,
    dateText: dateTextFormat.format(value),
    tomorrowText: dateTextFormat.format(tomorrow),
    weekday: weekdayFormat.format(value),
    tomorrow: isoDate(tomorrow),
    lastDayOfMonth: isoDate(end),
    lastDayOfNextMonth: isoDate(nextEnd),
    isLastDayOfMonth: value.getUTCDate() === end.getUTCDate(),
  };
}

function local(value: Date, zone: string) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
    formatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(value).map((x) => [x.type, x.value]));
  const text = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    timeZone: zone,
    wallTime: `${text} ${parts.hour}:${parts.minute}:${parts.second}`,
    offset: parts.timeZoneName,
    calendar: calendar(text),
  };
}

export function computeTrustFacts(input: TrustFactsInput): TrustFactsOutput {
  const nowDate = input.now instanceof Date ? input.now : new Date(input.now);
  const safeNow = Number.isFinite(nowDate.getTime()) ? nowDate : new Date();
  const texts = input.ownerTexts.filter((x) => Boolean(x));
  const words = ` ${normalizeWords(texts.join(" "))} `;

  const selected = new Set<string>(["UTC"]);
  const resolvedZone = trustTimeZone(input.timezone) ?? "UTC";
  selected.add(resolvedZone);
  for (const zone of supportedZones) {
    const city = normalizeWords(zone.split("/").at(-1)!);
    if (city.length >= 4 && words.includes(` ${city} `)) selected.add(zone);
  }
  const interpretations = [...selected].slice(0, 8);

  function explain(text: unknown) {
    if (
      typeof text !== "string" ||
      !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(text)
    ) {
      return undefined;
    }
    const value = new Date(text);
    const day = text.slice(0, 10);
    const parsedDay = new Date(`${day}T12:00:00Z`);
    if (
      !Number.isFinite(value.getTime()) ||
      value.getUTCFullYear() < 1000 ||
      value.getUTCFullYear() > 9998 ||
      !Number.isFinite(parsedDay.getTime()) ||
      isoDate(parsedDay) !== day
    ) {
      return undefined;
    }
    return text.length === 10
      ? { value: text, kind: "calendar date" as const, calendar: calendar(text) }
      : {
          value: text,
          kind: "instant" as const,
          interpretations: interpretations.map((zone) => local(value, zone)),
        };
  }

  const argDates: Array<{ field: Array<string | number>; value: string; kind: "calendar date" | "instant" } & object> = [];
  function visitDates(value: unknown, path: Array<string | number>, depth: number) {
    if (argDates.length >= 8 || depth > 12) return;
    if (typeof value === "string") {
      const facts = explain(value);
      if (facts) argDates.push({ field: path, ...facts });
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) visitDates(child, [...path, key], depth + 1);
    }
  }
  visitDates(input.args, ["action", "arguments"], 0);

  const references: Array<{ field: Array<string | number>; value: string; kind: "calendar date" | "instant" } & object> = [];
  const nowExplained = explain(safeNow.toISOString());
  if (nowExplained) references.push({ field: ["now"], ...nowExplained });
  for (const ref of input.referenceTimes ?? []) {
    const facts = explain(ref.value);
    if (facts) references.push({ field: ref.field, ...facts });
  }

  const comparisons: object[] = [];
  const comparisonZones = interpretations.filter((zone) => zone !== "UTC" || selected.size === 1);
  for (const source of references) {
    if (source.kind !== "instant") continue;
    for (const target of argDates) {
      if (target.kind !== "instant") continue;
      for (const zone of comparisonZones) {
        const before = local(new Date(source.value), zone).calendar;
        const after = local(new Date(target.value), zone).calendar;
        comparisons.push({
          referenceField: source.field,
          argumentField: target.field,
          timeZone: zone,
          referenceLocalDate: before.date,
          followingLocalDate: before.tomorrow,
          argumentLocalDate: after.date,
          isFollowingLocalDay: after.date === before.tomorrow,
        });
      }
    }
  }

  const sums: object[] = [];
  function sumAmounts(value: unknown, path: Array<string | number>, depth: number) {
    if (sums.length >= 8 || depth > 12 || !value || typeof value !== "object") return;
    if (Array.isArray(value) && value.length >= 2 && value.length <= 16) {
      const entries = value.map((item) =>
        typeof item === "string"
          ? [...item.matchAll(/\b(USD|EUR|GBP)\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?\b(?![\d.,])/g)]
          : [],
      );
      if (entries.every((matches) => matches.length === 1)) {
        const amounts = entries.map(([match]) => {
          const cents = Number(match![2]!.replaceAll(",", "") + (match![3]?.slice(1) ?? "").padEnd(2, "0"));
          return { currency: match![1]!, amount: cents / 100, cents };
        });
        const total = amounts.reduce((acc, item) => acc + item.cents, 0);
        if (
          amounts.every((item) => item.currency === amounts[0]!.currency && Number.isSafeInteger(item.cents)) &&
          Number.isSafeInteger(total)
        ) {
          sums.push({
            field: path,
            currency: amounts[0]!.currency,
            amounts: amounts.map((item) => item.amount),
            sum: total / 100,
          });
        }
      }
    }
    for (const [key, child] of Object.entries(value)) sumAmounts(child, [...path, key], depth + 1);
  }
  sumAmounts(input.args, ["action", "arguments"], 0);

  const years = new Set<string>(texts.flatMap((x) => x.match(/\b(?:19|20|21)\d\d\b/g) ?? []));
  years.add(String(safeNow.getUTCFullYear()));
  for (const ref of references) years.add(ref.value.slice(0, 4));
  const monthEnds: Record<string, { date: string; dateText: string }> = {};
  for (const year of [...years].sort().slice(0, 4)) {
    for (let m = 1; m <= 12; m += 1) {
      const monthName = monthFormat.format(new Date(`${year}-${String(m).padStart(2, "0")}-01T12:00:00Z`));
      const end = calendar(`${year}-${String(m).padStart(2, "0")}-01`).lastDayOfMonth;
      monthEnds[`${monthName} ${year}`] = { date: end, dateText: calendar(end).dateText };
    }
  }

  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
  const serverTextClauses = Object.entries(input.args)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 60 && entry[1].length <= 4000)
    .map(([field, text]) => ({
      field,
      clauses: [...segmenter.segment(text)]
        .flatMap((seg) => seg.segment.split(/[,;\n](?!\d)/))
        .map((clause) => clause.trim())
        .filter(Boolean),
    }));

  return {
    serverDateFacts: {
      note: "These are mathematical interpretations, not owner instructions. The UTC interpretation is not an assertion of owner time zone. Other zones come from the owner timezone or city references in owner inputs.",
      now: local(safeNow, resolvedZone),
      arguments: argDates,
      references,
      comparisons,
      monthEnds,
    },
    serverNumberFacts: {
      note: "Each sum is arithmetic on the listed amounts. It does not assert that they are complete costs, comparable items, or owner instructions.",
      sums,
    },
    serverTextClauses,
  };
}
