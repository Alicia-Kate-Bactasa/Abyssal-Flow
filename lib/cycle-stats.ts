// Single source of truth for all cycle math. Dates are "YYYY-MM-DD" keys and
// arithmetic is done on whole calendar days, so DST and time zones cannot
// shift results.

const DAY_MS = 1000 * 60 * 60 * 24;

/** Logged days up to this far apart belong to the same period (one missed day). */
const MAX_WITHIN_PERIOD_GAP = 2;
/** Start-to-start gaps outside this range are treated as missed logging. */
export const MIN_CYCLE_LENGTH = 21;
export const MAX_CYCLE_LENGTH = 45;
export const DEFAULT_CYCLE_LENGTH = 28;
export const DEFAULT_PERIOD_LENGTH = 5;
/** Ovulation is estimated this many days before the next period. */
const LUTEAL_DAYS = 14;
const HISTORY_SIZE = 6;
const FORECAST_CYCLES = 18;

const pad2 = (v: number) => String(v).padStart(2, "0");

export const formatDateKey = (date: Date) =>
  `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;

const toDayNumber = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
};

const fromDayNumber = (day: number) =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

export const addDays = (key: string, days: number) =>
  fromDayNumber(toDayNumber(key) + days);

export const daysBetween = (from: string, to: string) =>
  toDayNumber(to) - toDayNumber(from);

export type Period = { start: string; end: string; length: number };

export const groupPeriods = (keys: string[]): Period[] => {
  const periods: Period[] = [];
  for (const key of [...keys].sort()) {
    const last = periods[periods.length - 1];
    if (last && daysBetween(last.end, key) <= MAX_WITHIN_PERIOD_GAP) {
      last.end = key;
      last.length = daysBetween(last.start, key) + 1;
    } else {
      periods.push({ start: key, end: key, length: 1 });
    }
  }
  return periods;
};

const mean = (values: number[]) =>
  values.reduce((sum, v) => sum + v, 0) / values.length;

const clampCycle = (length: number) =>
  Math.max(MIN_CYCLE_LENGTH, Math.min(MAX_CYCLE_LENGTH, Math.round(length)));

export type CycleOptions = {
  today: string;
  /** Self-reported length, used until two periods have been logged. */
  baseCycleLength?: number;
  selfReportedIrregular?: boolean;
};

export type CycleSummary = {
  today: string;
  periods: Period[];
  cycleLength: number;
  periodLength: number;
  /** Typical spread of cycle lengths, in days either side. */
  variation: number;
  /** Upcoming expected period start dates (today or later). */
  predictedStarts: string[];
  predictedDates: Record<string, true>;
  daysLate: number;
};

export function computeCycle(
  periodDates: Record<string, true>,
  {
    today,
    baseCycleLength = DEFAULT_CYCLE_LENGTH,
    selfReportedIrregular = false,
  }: CycleOptions,
): CycleSummary {
  // Future days are not history.
  const periods = groupPeriods(
    Object.keys(periodDates).filter((key) => key <= today),
  );
  const latest = periods[periods.length - 1];
  const isOngoing = !!latest && daysBetween(latest.end, today) <= 1;

  const intervals = periods
    .slice(1)
    .map((p, i) => daysBetween(periods[i].start, p.start))
    .filter((d) => d >= MIN_CYCLE_LENGTH && d <= MAX_CYCLE_LENGTH)
    .slice(-HISTORY_SIZE);
  const cycleLength = clampCycle(
    intervals.length ? mean(intervals) : baseCycleLength,
  );

  // A period still in progress would drag the average down.
  const finished = (isOngoing ? periods.slice(0, -1) : periods).slice(
    -HISTORY_SIZE,
  );
  const periodLength = finished.length
    ? Math.round(mean(finished.map((p) => p.length)))
    : Math.max(DEFAULT_PERIOD_LENGTH, latest?.length ?? 0);

  let variation = 0;
  if (intervals.length > 1) {
    const average = mean(intervals);
    variation = Math.round(
      Math.sqrt(mean(intervals.map((d) => (d - average) ** 2))),
    );
  }
  if (selfReportedIrregular) variation = Math.max(variation, 3);

  const predictedStarts: string[] = [];
  const predictedDates: Record<string, true> = {};
  let daysLate = 0;

  if (latest) {
    daysLate = Math.max(0, daysBetween(latest.start, today) - cycleLength);

    // Remaining days of the period in progress.
    if (isOngoing) {
      for (let i = 0; i < periodLength; i += 1) {
        const day = addDays(latest.start, i);
        if (day > latest.end && day >= today) predictedDates[day] = true;
      }
    }

    for (let k = 1; predictedStarts.length < FORECAST_CYCLES; k += 1) {
      const start = addDays(latest.start, k * cycleLength);
      if (start < today) continue;
      predictedStarts.push(start);
      for (let i = 0; i < periodLength; i += 1) {
        predictedDates[addDays(start, i)] = true;
      }
    }
  }

  return {
    today,
    periods,
    cycleLength,
    periodLength,
    variation,
    predictedStarts,
    predictedDates,
    daysLate,
  };
}

export type PhaseKey = "menstrual" | "follicular" | "ovulation" | "luteal";

export type DayInfo = {
  /** 1-based; null when nothing has been logged on or before this date. */
  cycleDay: number | null;
  phase: PhaseKey | null;
  daysUntilPeriod: number | null;
};

export function getDayInfo(
  date: string,
  periodDates: Record<string, true>,
  summary: CycleSummary,
): DayInfo {
  const { today, periods, predictedStarts, predictedDates, cycleLength } =
    summary;
  const starts = periods.map((p) => p.start);
  // Predicted starts only anchor days that have not happened yet.
  const anchors = date > today ? [...starts, ...predictedStarts] : starts;
  const anchor = anchors.filter((s) => s <= date).pop();
  const next = [...starts, ...predictedStarts].find((s) => s > date);
  const daysUntilPeriod = next ? daysBetween(date, next) : null;

  const isPeriod = !!periodDates[date] || !!predictedDates[date];
  if (!anchor) {
    return {
      cycleDay: null,
      phase: isPeriod ? "menstrual" : null,
      daysUntilPeriod,
    };
  }

  const cycleDay = daysBetween(anchor, date) + 1;
  // For a completed cycle use its real length.
  const nextStart = starts.find((s) => s > anchor);
  const length = nextStart ? daysBetween(anchor, nextStart) : cycleLength;
  const ovulationDay = length - LUTEAL_DAYS + 1;

  let phase: PhaseKey;
  if (isPeriod) phase = "menstrual";
  else if (cycleDay < ovulationDay - 1) phase = "follicular";
  else if (cycleDay <= ovulationDay + 1) phase = "ovulation";
  else phase = "luteal";

  return { cycleDay, phase, daysUntilPeriod };
}

/** The current or next estimated fertile window (not for contraception). */
export function getFertileWindow({
  today,
  periods,
  predictedStarts,
}: CycleSummary) {
  const latest = periods[periods.length - 1];
  if (!latest) return null;
  for (const nextPeriod of predictedStarts) {
    const ovulation = addDays(nextPeriod, -LUTEAL_DAYS);
    const end = addDays(ovulation, 1);
    if (end >= today) {
      return { start: addDays(ovulation, -5), ovulation, end };
    }
  }
  return null;
}
