/** Synthetic signups seeded into the PostHog test project, at fixed instants in March 2025. */
export const SEED_EVENT = "hm_ci_signup";
export const SEED_FROM = "2025-03-01 00:00:00";
export const SEED_TO = "2025-03-21 00:00:00";

export interface SeedEvent {
  uuid: string;
  distinct_id: string;
  timestamp: string;
  plan?: string;
  revenue?: string;
}

const PLANS = ["free", "pro", "team"];
const PRICES: Record<string, string> = { free: "0", pro: "29.99", team: "99.00" };

const NEW_YORK_DAY_EDGES = [
  "2025-03-09T06:59:59.999999Z",
  "2025-03-09T07:00:00.000000Z",
  "2025-03-10T03:59:59.999999Z",
  "2025-03-10T04:00:00.000000Z",
  "2025-03-02T04:59:59.000000Z",
  "2025-03-02T05:00:00.000000Z",
];

export function seedEvents(): SeedEvent[] {
  const start = Date.parse("2025-03-01T00:00:00Z");
  const span = 20 * 86_400;
  const events: SeedEvent[] = [];
  for (let i = 0; i < 480 + NEW_YORK_DAY_EDGES.length; i++) {
    const timestamp =
      i < 480
        ? new Date(start + ((i * 3571) % span) * 1000).toISOString().replace("Z", "000Z")
        : (NEW_YORK_DAY_EDGES[i - 480] as string);
    const plan = i % 11 === 0 ? undefined : PLANS[(i * 5) % 3];
    const revenue = plan === undefined ? undefined : i % 13 === 0 ? "0.10" : PRICES[plan];
    events.push({
      uuid: `0193b8a2-0000-7000-8000-${i.toString(16).padStart(12, "0")}`,
      distinct_id: `user-${(i * 7) % 97}`,
      timestamp,
      ...(plan !== undefined ? { plan } : {}),
      ...(revenue !== undefined ? { revenue } : {}),
    });
  }
  return events;
}
