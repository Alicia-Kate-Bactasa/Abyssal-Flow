import { getCachedAuthUser } from "../lib/auth-session";
import { supabaseClient } from "../lib/supabase";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  computeCycle,
  type CycleSummary,
  DEFAULT_CYCLE_LENGTH,
  formatDateKey,
  MAX_CYCLE_LENGTH,
  MIN_CYCLE_LENGTH,
} from "../lib/cycle-stats";
import { loadCycleSnapshot, saveDayLog } from "../lib/cycle-sync";

export type LogEntry = {
  moods: string[];
  symptoms: string[];
};

export type CycleProfile = {
  nickname: string;
  birthday: string;
  cycleRegularity: string | null;
  healthHistory: string[];
  medicalCheckups: string | null;
  medications: string[];
  typicalFlow: string | null;
  symptoms: string[];
  moods: string[];
  comfortFood: string[];
  cycleLength: number;
};

type CycleDataContextValue = {
  periodDates: Record<string, true>;
  predictedDates: Record<string, true>;
  logs: Record<string, LogEntry>;
  profile: CycleProfile;
  togglePeriodDate: (date: Date) => void;
  replacePeriodDates: (newDates: Record<string, true>) => Promise<void>;
  setPeriodDatesForMonth: (year: number, month: number, days: number[]) => void;
  logMoodSymptoms: (date: Date, moods: string[], symptoms: string[]) => void;
  updateProfile: (patch: Partial<CycleProfile>) => void;
  setCycleLength: (length: number) => void;
  getPeriodDaysForMonth: (year: number, month: number) => number[];
  getPredictedDaysForMonth: (year: number, month: number) => number[];
  getLogsForDate: (date: Date) => LogEntry | null;
  getLatestPeriodStart: () => Date | null;
  getCycleStats: () => {
    avgCycleLength: number;
    avgPeriodLength: number;
    cycleLength: number;
  };
  getSymptomFrequencyForMonth: (
    year: number,
    month: number,
  ) => { label: string; count: number }[];
  selectedLogDate: Date | null;
  setSelectedLogDate: (d: Date | null) => void;
  getSelectedLogDate: () => Date | null;
  logModalRequestCount: number;
  requestLogModal: () => void;
  predictedStarts: string[];
  cycle: CycleSummary;
  resetStore: () => void;
  fetchRemoteCycles: (force?: boolean) => Promise<void>;
  logNewCycle: (
    startDate: string | Date,
    endDate?: string | Date,
  ) => Promise<void>;
  daysLate: number;
};

const CycleDataContext = createContext<CycleDataContextValue | null>(null);

export { formatDateKey };

export const parseDateKey = (key: string) => {
  const [year, month, day] = key.split("-").map((part) => Number(part));
  return new Date(year, month - 1, day);
};

const isSameMonth = (date: Date, year: number, month: number) =>
  date.getFullYear() === year && date.getMonth() === month;

const sortDateKeys = (keys: string[]) =>
  [...keys].sort(
    (a, b) => parseDateKey(a).getTime() - parseDateKey(b).getTime(),
  );

// Splits dates into runs of consecutive days, one database row each.
const toStorageRanges = (keys: string[]) => {
  const ranges: { start_date: string; end_date: string }[] = [];
  for (const key of [...keys].sort()) {
    const last = ranges[ranges.length - 1];
    if (last) {
      const next = parseDateKey(last.end_date);
      next.setDate(next.getDate() + 1);
      if (formatDateKey(next) === key) {
        last.end_date = key;
        continue;
      }
    }
    ranges.push({ start_date: key, end_date: key });
  }
  return ranges;
};

const defaultProfile: CycleProfile = {
  nickname: "",
  birthday: "",
  cycleRegularity: null,
  healthHistory: [],
  medicalCheckups: null,
  medications: [],
  typicalFlow: null,
  symptoms: [],
  moods: [],
  comfortFood: [],
  cycleLength: DEFAULT_CYCLE_LENGTH,
};

export function CycleDataProvider({ children }: { children: React.ReactNode }) {
  const [periodDates, setPeriodDates] = useState<Record<string, true>>({});
  const [logs, setLogs] = useState<Record<string, LogEntry>>({});
  const [profile, setProfile] = useState<CycleProfile>(defaultProfile);
  const [selectedLogDate, setSelectedLogDateState] = useState<Date | null>(
    null,
  );
  const [logModalRequestCount, setLogModalRequestCount] = useState(0);

  // ─── Write-lock: blocks fetchRemoteCycles while a save is in-flight ────────
  // When replacePeriodDates starts, it sets this to true. fetchRemoteCycles
  // will bail out immediately if it finds this true, preventing it from
  // pulling stale (pre-upsert) data from Supabase and wiping local state.
  // The lock is released only after the Supabase upsert settles.
  const saveInFlightRef = useRef(false);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSavesRef = useRef(0);
  // Set while there are unsaved, locally toggled dates (onboarding calendar).
  const hasLocalDraftRef = useRef(false);

  // Clears in-memory state only. It must never write to the database.
  const resetStore = useCallback(() => {
    hasLocalDraftRef.current = false;
    setPeriodDates({});
    setLogs({});
    setProfile(defaultProfile);
  }, []);

  const setSelectedLogDate = useCallback((d: Date | null) => {
    if (!d) {
      setSelectedLogDateState((prev) => (prev === null ? prev : null));
      return;
    }
    const copy = new Date(d);
    copy.setHours(0, 0, 0, 0);
    setSelectedLogDateState((prev) => {
      if (prev && formatDateKey(prev) === formatDateKey(copy)) {
        return prev;
      }
      return copy;
    });
  }, []);

  const getSelectedLogDate = useCallback(
    () => (selectedLogDate ? new Date(selectedLogDate) : null),
    [selectedLogDate],
  );
  const requestLogModal = useCallback(() => {
    setLogModalRequestCount((count) => count + 1);
  }, []);

  // Everything derived from the logged days is computed here, once.
  const todayKey = formatDateKey(new Date());
  const cycle = useMemo(
    () =>
      computeCycle(periodDates, {
        today: todayKey,
        baseCycleLength: profile.cycleLength || DEFAULT_CYCLE_LENGTH,
        selfReportedIrregular: ["irregular", "unsure"].includes(
          profile.cycleRegularity?.toLowerCase() ?? "",
        ),
      }),
    [periodDates, todayKey, profile.cycleLength, profile.cycleRegularity],
  );
  const { predictedDates, predictedStarts, daysLate } = cycle;

  // ─── replacePeriodDates ─────────────────────────────────────────────────────
  // Single source of truth for all period-date mutations that need cloud sync.
  // Acquires saveInFlightRef before any async work so fetchRemoteCycles
  // cannot race and overwrite state while the upsert is pending.
  const replacePeriodDates = useCallback(
    async (newDates: Record<string, true>) => {
      saveInFlightRef.current = true;
      pendingSavesRef.current += 1;
      hasLocalDraftRef.current = false;

      setPeriodDates(newDates);

      const persist = async () => {
        const user = await getCachedAuthUser();
        if (!user) return;

        // Only strictly consecutive days share a row, so that reloading never
        // marks a day the user did not log.
        const rows = toStorageRanges(Object.keys(newDates)).map((range) => ({
          user_id: user.id,
          ...range,
        }));

        const { data: previous, error: readError } = await supabaseClient
          .from("period_cycles")
          .select("user_id,start_date,end_date")
          .eq("user_id", user.id);
        if (readError) throw readError;

        const { error: deleteError } = await supabaseClient
          .from("period_cycles")
          .delete()
          .eq("user_id", user.id);
        if (deleteError) throw deleteError;

        if (!rows.length) return;
        const { error: insertError } = await supabaseClient
          .from("period_cycles")
          .insert(rows);
        if (insertError) {
          // Put the old history back rather than leaving the user with none.
          if (previous?.length) {
            await supabaseClient.from("period_cycles").insert(previous);
          }
          throw insertError;
        }
      };

      const queued = saveQueueRef.current.then(persist);
      saveQueueRef.current = queued.catch(() => {});
      try {
        await queued;
      } catch (err) {
        console.error("Cloud sync failed:", err);
        throw err;
      } finally {
        pendingSavesRef.current -= 1;
        saveInFlightRef.current = pendingSavesRef.current > 0;
      }
    },
    [],
  );

  // ─── logNewCycle ────────────────────────────────────────────────────────────
  const logNewCycle = useCallback(
    async (startDate: string | Date, endDate?: string | Date) => {
      try {
        const toIso = (d: string | Date) => {
          const dt = typeof d === "string" ? new Date(d + "T00:00:00") : d;
          dt.setHours(0, 0, 0, 0);
          return formatDateKey(dt);
        };

        const startIso = toIso(startDate);
        const endIso = endDate ? toIso(endDate) : startIso;

        const next: Record<string, true> = { ...periodDates };
        const rangeStart = new Date(startIso + "T00:00:00");
        const rangeEnd = new Date(endIso + "T00:00:00");

        for (
          let d = new Date(rangeStart);
          d.getTime() <= rangeEnd.getTime();
          d.setDate(d.getDate() + 1)
        ) {
          next[formatDateKey(new Date(d))] = true;
        }

        await replacePeriodDates(next);
      } catch (err) {
        console.error("Failed to log new cycle:", err);
        throw err;
      }
    },
    [periodDates, replacePeriodDates],
  );

  // ─── fetchRemoteCycles ──────────────────────────────────────────────────────
  // Guarded by BOTH an in-flight lock (fetchInFlightRef) and the write-lock
  // (saveInFlightRef). If a save is happening, bail immediately — the local
  // state is already correct and the cloud will catch up on the next fetch.
  const fetchInFlightRef = useRef(false);

  const fetchRemoteCycles = useCallback(async (force = false) => {
    if (force) hasLocalDraftRef.current = false;
    if (hasLocalDraftRef.current) return;
    if (fetchInFlightRef.current || saveInFlightRef.current) return;
    fetchInFlightRef.current = true;
    try {
      const user = await getCachedAuthUser();
      if (!user) return;

      const { data, error } = await supabaseClient
        .from("period_cycles")
        .select("start_date,end_date")
        .eq("user_id", user.id);

      if (error) {
        console.error("❌ Failed to load period_cycles:", error);
        return;
      }

      if (saveInFlightRef.current || hasLocalDraftRef.current) return;

      const next: Record<string, true> = {};
      (data || []).forEach((row: any) => {
        const [sy, sm, sd] = (row.start_date as string).split("-").map(Number);
        const [ey, em, ed] = (row.end_date as string).split("-").map(Number);
        const start = new Date(sy, sm - 1, sd);
        const end = new Date(ey, em - 1, ed);
        for (
          let d = new Date(start);
          d.getTime() <= end.getTime();
          d.setDate(d.getDate() + 1)
        ) {
          next[formatDateKey(new Date(d))] = true;
        }
      });

      setPeriodDates(next);
    } catch (err) {
      console.error("Error fetching period cycles:", err);
    } finally {
      fetchInFlightRef.current = false;
    }
  }, []);

  // Profile and mood/symptom logs. Reloaded on every sign-in, not just on mount.
  const loadSnapshot = useCallback(async () => {
    try {
      const snapshot = await loadCycleSnapshot();
      setLogs(snapshot.logs);
      setProfile((prev) => ({ ...prev, ...snapshot.profile }));
    } catch (err) {
      console.error("Failed to load profile and logs:", err);
    }
  }, []);

  useEffect(() => {
    const { data: authListener } = supabaseClient.auth.onAuthStateChange(
      (event, session) => {
        if (event === "SIGNED_OUT") {
          resetStore();
        } else if (
          session &&
          (event === "SIGNED_IN" || event === "INITIAL_SESSION")
        ) {
          // Supabase calls made inside this callback can deadlock; defer them.
          setTimeout(() => {
            fetchRemoteCycles();
            loadSnapshot();
          }, 0);
        }
      },
    );
    return () => {
      authListener.subscription.unsubscribe();
    };
  }, [fetchRemoteCycles, loadSnapshot, resetStore]);

  const togglePeriodDate = useCallback((date: Date) => {
    const key = formatDateKey(date);
    hasLocalDraftRef.current = true;
    setPeriodDates((prev) => {
      if (prev[key]) {
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: true };
    });
  }, []);

  // ─── setPeriodDatesForMonth ─────────────────────────────────────────────────
  // Kept for in-memory use by the AddModal calendar, but callers must call
  // replacePeriodDates(nextDates) to persist — see _layout.tsx.
  const setPeriodDatesForMonth = useCallback(
    (year: number, month: number, days: number[]) => {
      setPeriodDates((prev) => {
        const next = { ...prev };
        Object.keys(next).forEach((key) => {
          const date = parseDateKey(key);
          if (isSameMonth(date, year, month)) delete next[key];
        });
        days.forEach((day) => {
          const key = formatDateKey(new Date(year, month, day));
          next[key] = true;
        });
        return next;
      });
    },
    [],
  );

  const getPeriodDaysForMonth = useCallback(
    (year: number, month: number) =>
      sortDateKeys(Object.keys(periodDates))
        .map(parseDateKey)
        .filter((date) => isSameMonth(date, year, month))
        .map((date) => date.getDate()),
    [periodDates],
  );

  const getPredictedDaysForMonth = useCallback(
    (year: number, month: number) =>
      sortDateKeys(Object.keys(predictedDates))
        .map(parseDateKey)
        .filter((date) => isSameMonth(date, year, month))
        .map((date) => date.getDate()),
    [predictedDates],
  );

  const logMoodSymptoms = useCallback(
    (date: Date, moods: string[], symptoms: string[]) => {
      const key = formatDateKey(date);
      setLogs((prev) => ({
        ...prev,
        [key]: { moods, symptoms },
      }));
      saveDayLog(key, { moods, symptoms }).catch((err) =>
        console.error("Failed to save log:", err),
      );
    },
    [],
  );

  const updateProfile = useCallback((patch: Partial<CycleProfile>) => {
    setProfile((prev) => ({ ...prev, ...patch }));
  }, []);

  const setCycleLength = useCallback((length: number) => {
    setProfile((prev) => ({
      ...prev,
      cycleLength: Math.max(
        MIN_CYCLE_LENGTH,
        Math.min(MAX_CYCLE_LENGTH, Math.round(length)),
      ),
    }));
  }, []);

  const getLogsForDate = useCallback(
    (date: Date) => logs[formatDateKey(date)] ?? null,
    [logs],
  );

  const getLatestPeriodStart = useCallback(() => {
    const latest = cycle.periods[cycle.periods.length - 1];
    return latest ? parseDateKey(latest.start) : null;
  }, [cycle]);

  const getCycleStats = useCallback(
    () => ({
      avgCycleLength: cycle.cycleLength,
      avgPeriodLength: cycle.periodLength,
      cycleLength: cycle.cycleLength,
    }),
    [cycle],
  );

  const getSymptomFrequencyForMonth = useCallback(
    (year: number, month: number) => {
      const tally = new Map<string, number>();
      Object.entries(logs).forEach(([key, entry]) => {
        const date = parseDateKey(key);
        if (!isSameMonth(date, year, month)) return;

        // THE BULLETPROOF FIX:
        // We strictly check if it's an Array. If it's a string, undefined, or
        // anything else weird from the database, we force it to be an empty array.
        const symptomsList = Array.isArray(entry.symptoms)
          ? entry.symptoms
          : [];

        symptomsList.forEach((symptom) => {
          tally.set(symptom, (tally.get(symptom) ?? 0) + 1);
        });
      });
      return Array.from(tally.entries())
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count);
    },
    [logs],
  );

  const value = useMemo(
    () => ({
      periodDates,
      predictedDates,
      logs,
      profile,
      togglePeriodDate,
      replacePeriodDates,
      setPeriodDatesForMonth,
      logMoodSymptoms,
      updateProfile,
      setCycleLength,
      predictedStarts,
      cycle,
      getPeriodDaysForMonth,
      getPredictedDaysForMonth,
      getLogsForDate,
      getLatestPeriodStart,
      getCycleStats,
      getSymptomFrequencyForMonth,
      resetStore,
      fetchRemoteCycles,
      logNewCycle,
      daysLate,
      selectedLogDate,
      setSelectedLogDate,
      getSelectedLogDate,
      logModalRequestCount,
      requestLogModal,
    }),
    [
      periodDates,
      predictedDates,
      logs,
      profile,
      togglePeriodDate,
      replacePeriodDates,
      setPeriodDatesForMonth,
      logMoodSymptoms,
      updateProfile,
      setCycleLength,
      predictedStarts,
      cycle,
      getPeriodDaysForMonth,
      getPredictedDaysForMonth,
      getLogsForDate,
      getLatestPeriodStart,
      getCycleStats,
      getSymptomFrequencyForMonth,
      resetStore,
      fetchRemoteCycles,
      logNewCycle,
      daysLate,
      selectedLogDate,
      setSelectedLogDate,
      getSelectedLogDate,
      logModalRequestCount,
      requestLogModal,
    ],
  );

  return (
    <CycleDataContext.Provider value={value}>
      {children}
    </CycleDataContext.Provider>
  );
}

export function useCycleData() {
  const context = useContext(CycleDataContext);
  if (!context)
    throw new Error("useCycleData must be used within CycleDataProvider");
  return context;
}
