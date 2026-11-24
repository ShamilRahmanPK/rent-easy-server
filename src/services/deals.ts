import { getSetting, setSetting } from "./settings.js";

// How RentEasy handles a deal: the advance that reserves a home, how long the hold lasts, and the service fee.
export interface DealSettings {
  serviceFeeMode: "fixed" | "percent";
  // PHP when fixed, a percentage of the first month's rent when percent.
  serviceFeeValue: number;
  // How many months of rent the advance is.
  advanceMonths: number;
  // Days a home stays reserved after the advance is received.
  holdDays: number;
  // Days the owner has to answer an offer before the team is reminded.
  ownerAnswerDays: number;
}

export const DEAL_DEFAULTS: DealSettings = { serviceFeeMode: "fixed", serviceFeeValue: 3000, advanceMonths: 1, holdDays: 3, ownerAnswerDays: 2 };
const KEY = "deals";

export async function getDealSettings(): Promise<DealSettings> {
  const stored = await getSetting(KEY);
  if (!stored) return { ...DEAL_DEFAULTS };
  try {
    return { ...DEAL_DEFAULTS, ...(JSON.parse(stored) as Partial<DealSettings>) };
  } catch {
    return { ...DEAL_DEFAULTS };
  }
}

export async function saveDealSettings(values: DealSettings): Promise<DealSettings> {
  await setSetting(KEY, JSON.stringify(values));
  return values;
}

export function serviceFeeFor(settings: DealSettings, monthlyRent: number): number {
  const fee = settings.serviceFeeMode === "percent" ? (monthlyRent * settings.serviceFeeValue) / 100 : settings.serviceFeeValue;
  return Math.round(fee * 100) / 100;
}
