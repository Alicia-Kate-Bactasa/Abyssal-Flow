import { getCachedAuthUser } from "./auth-session";
import { supabaseClient } from "./supabase";
import type { CycleProfile, LogEntry } from "../hooks/use-cycle-store";

type DayRecord = {
  period?: boolean;
  moods?: string[];
  symptoms?: string[];
};

// 1. We added moods and symptoms to the expected Supabase response
type SupabaseRow = {
  log_date: string;
  source: string | null;
  moods: string[] | null;
  symptoms: string[] | null;
};

const HEALTH_ID_TO_KEY: Record<number, string> = {
  1: "pcos",
  2: "endometriosis",
  3: "fibroids",
  4: "thyroid",
  5: "none",
};

const MEDICATION_ID_TO_KEY: Record<number, string> = {
  1: "birth_control",
  2: "hormonal",
  3: "painkillers",
  4: "none",
};

const SYMPTOM_ID_TO_KEY: Record<number, string> = {
  1: "cramps",
  2: "bloating",
  3: "breast",
  4: "backpain",
  5: "acne",
  6: "headaches",
};

const MOOD_ID_TO_KEY: Record<number, string> = {
  1: "anxiety",
  2: "irritability",
  3: "lowmood",
  4: "fatigue",
  5: "nochange",
};

const FOOD_ID_TO_KEY: Record<number, string> = {
  1: "sweet",
  2: "salty",
  3: "savory",
  4: "spicy",
};

const decodeRowSource = (source: string | null) => {
  if (!source) return { period: true } as DayRecord;
  if (source === "manual" || source === "period") return { period: true };

  try {
    const parsed = JSON.parse(source) as DayRecord;
    return parsed;
  } catch {
    return { period: source.includes("period") };
  }
};

const safeAuthUserId = async () => {
  const user = await getCachedAuthUser();
  return user?.id ?? null;
};

export async function loadCycleSnapshot() {
  const userId = await safeAuthUserId();
  if (!userId) {
    return {
      nickname: "",
      profile: {},
      periodDates: {} as Record<string, true>,
      logs: {} as Record<string, LogEntry>,
    };
  }

  // 3. We explicitly ask Supabase to return the new moods and symptoms columns
  const [
    profileResult,
    periodResult,
    healthResult,
    medicationResult,
    symptomResult,
    moodResult,
    foodResult,
  ] = await Promise.all([
    supabaseClient
      .from("profiles")
      .select(
        "nickname,birthday,cycle_regularity,cycle_length,typical_flow,medical_checkups",
      )
      .eq("id", userId)
      .maybeSingle(),
    supabaseClient
      .from("period_logs")
      .select("log_date,source,moods,symptoms")
      .eq("user_id", userId),
    supabaseClient
      .from("profile_health_history")
      .select("item_id")
      .eq("user_id", userId),
    supabaseClient
      .from("profile_medications")
      .select("item_id")
      .eq("user_id", userId),
    supabaseClient
      .from("profile_symptoms")
      .select("item_id")
      .eq("user_id", userId),
    supabaseClient
      .from("profile_moods")
      .select("item_id")
      .eq("user_id", userId),
    supabaseClient
      .from("profile_comfort_food")
      .select("item_id")
      .eq("user_id", userId),
  ]);

  const periodDates: Record<string, true> = {};
  const logs: Record<string, LogEntry> = {};

  (periodResult.data ?? []).forEach((row: SupabaseRow) => {
    const decoded = decodeRowSource(row.source);
    if (decoded.period) {
      periodDates[row.log_date] = true;
    }

    // 4. We pull from the new columns directly!
    const rowMoods = row.moods ?? [];
    const rowSymptoms = row.symptoms ?? [];

    // We keep the 'decoded' fallback just in case you have old historical data
    const finalMoods = rowMoods.length ? rowMoods : (decoded.moods ?? []);
    const finalSymptoms = rowSymptoms.length
      ? rowSymptoms
      : (decoded.symptoms ?? []);

    if (finalMoods.length || finalSymptoms.length) {
      logs[row.log_date] = {
        moods: finalMoods,
        symptoms: finalSymptoms,
      };
    }
  });

  const profile = {
    birthday: profileResult.data?.birthday ?? "",
    cycleRegularity: profileResult.data?.cycle_regularity ?? null,
    healthHistory: (healthResult.data ?? [])
      .map((row) => HEALTH_ID_TO_KEY[row.item_id as number])
      .filter(Boolean),
    medicalCheckups: profileResult.data?.medical_checkups ?? null,
    medications: (medicationResult.data ?? [])
      .map((row) => MEDICATION_ID_TO_KEY[row.item_id as number])
      .filter(Boolean),
    typicalFlow: profileResult.data?.typical_flow ?? null,
    symptoms: (symptomResult.data ?? [])
      .map((row) => SYMPTOM_ID_TO_KEY[row.item_id as number])
      .filter(Boolean),
    moods: (moodResult.data ?? [])
      .map((row) => MOOD_ID_TO_KEY[row.item_id as number])
      .filter(Boolean),
    comfortFood: (foodResult.data ?? [])
      .map((row) => FOOD_ID_TO_KEY[row.item_id as number])
      .filter(Boolean),
    cycleLength: Number(profileResult.data?.cycle_length) || 28,
  } as Partial<CycleProfile>;

  return {
    nickname: profileResult.data?.nickname ?? "",
    profile,
    periodDates,
    logs,
  };
}

// Writes a single day. Other days are never touched.
export async function saveDayLog(dateKey: string, entry: LogEntry) {
  const userId = await safeAuthUserId();
  if (!userId) return;

  const { error } = await supabaseClient.from("period_logs").upsert(
    {
      user_id: userId,
      log_date: dateKey,
      source: "manual",
      moods: entry.moods,
      symptoms: entry.symptoms,
    },
    { onConflict: "user_id,log_date" },
  );
  if (error) throw error;
}
