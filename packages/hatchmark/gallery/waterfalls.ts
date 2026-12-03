import type {
  DateSpan,
  MetricInfo,
  WaterfallData,
} from "@hatchmark/render/compiler/dashboard-data.js";
import { dashboard, METRICS, span } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const usd = { type: "currency", currency: "USD" } as const;
const info = (
  name: string,
  label: string,
  better: MetricInfo["better"],
  format: MetricInfo["format"] = usd,
): MetricInfo => ({ name, label, format, better });

const SAAS: Record<string, MetricInfo> = {
  arr: { ...info("arr", "ARR", "up"), nature: "point" },
  new_arr: info("new_arr", "New ARR", "up"),
  expansion_arr: info("expansion_arr", "Expansion ARR", "up"),
  contraction_arr: info("contraction_arr", "Contraction ARR", "up"),
  churned_arr: info("churned_arr", "Churned ARR", "up"),
  seat_expansion_arr: info("seat_expansion_arr", "Expansion from seat upgrades", "up"),
  plan_upgrade_arr: info("plan_upgrade_arr", "Upgrades to the Business plan", "up"),
  open_tickets: {
    ...info("open_tickets", "Open tickets", "down", { type: "number" }),
    nature: "point",
  },
  tickets_opened: info("tickets_opened", "Opened", "down", { type: "number" }),
  tickets_solved: info("tickets_solved", "Solved", "down", { type: "number" }),
  tickets_merged: info("tickets_merged", "Merged as duplicates", "down", { type: "number" }),
  cash: { ...info("cash", "Cash balance", "up"), nature: "point" },
  collections: info("collections", "Customer collections", "up"),
  payroll: info("payroll", "Payroll", "up"),
  vendors: info("vendors", "Vendors and cloud", "up"),
  financing: info("financing", "Credit line drawn", "up"),
  headcount: {
    ...info("headcount", "Headcount", "neutral", { type: "number" }),
    nature: "point",
  },
  hires: info("hires", "Hires", "neutral", { type: "number" }),
  departures: info("departures", "Departures", "neutral", { type: "number" }),
  transfers: info("transfers", "Transfers in from other teams", "neutral", { type: "number" }),
  ...Object.fromEntries(
    [
      ["subscriptions", "Subscriptions"],
      ["services", "Professional services"],
      ["interest", "Interest earned"],
      ["salaries", "Salaries"],
      ["benefits", "Benefits and payroll tax"],
      ["hosting", "Hosting"],
      ["software", "Software"],
      ["rent", "Rent"],
      ["marketing", "Marketing"],
      ["taxes", "Taxes"],
    ].map(([name, label]) => [name, info(name as string, label as string, "up")]),
  ),
};

const FY = span("2026-01-01", "2026-11-01");
const Q3 = span("2026-07-01", "2026-10-01");
const OCT = span("2026-10-01", "2026-11-01");

function waterfall(
  id: string,
  title: string | undefined,
  metric: string,
  opening: number | null,
  steps: [string, number | null][],
  closing: number | null,
  extra: Omit<Partial<WaterfallData>, "window"> & { window?: DateSpan | null } = {},
): WaterfallData {
  const { window = FY, ...rest } = extra;
  const moved = steps.reduce((sum, [, v]) => sum + (v ?? 0), 0);
  const gap = opening === null || closing === null ? 0 : closing - opening - moved;
  return {
    type: "waterfall",
    id,
    ...(title === undefined ? {} : { title }),
    span: 12,
    metric,
    opening,
    steps: steps.map(([m, value]) => ({ metric: m, value })),
    closing,
    ...(Math.abs(gap) > 1e-6 ? { unexplained: gap } : {}),
    ...(window === null ? {} : { window }),
    ...rest,
  };
}

const variant = (name: string, title: string, ...blocks: WaterfallData[]): GalleryVariant => ({
  component: "waterfall",
  variant: name,
  title,
  data: { ...dashboard(name, title, blocks), metrics: { ...METRICS, ...SAAS } },
});

const ARR_STEPS: [string, number][] = [
  ["new_arr", 1_942_500],
  ["expansion_arr", 1_118_300],
  ["contraction_arr", -384_900],
  ["churned_arr", -706_400],
];

const CASH_LINES: [string, number][] = [
  ["subscriptions", 6_912_000],
  ["services", 884_000],
  ["interest", 41_000],
  ["salaries", -4_310_000],
  ["benefits", -1_036_000],
  ["hosting", -702_000],
  ["software", -288_000],
  ["rent", -540_000],
  ["marketing", -916_000],
  ["taxes", -382_000],
];

export const WATERFALLS: GalleryVariant[] = [
  variant(
    "waterfall-arr",
    "ARR bridge: start, new, expansion, contraction, churn, end",
    waterfall(
      "arr_bridge",
      "ARR grew $1.97M this year, led by new business",
      "arr",
      8_421_600,
      ARR_STEPS,
      10_391_100,
    ),
  ),
  variant(
    "waterfall-unexplained",
    "Steps that miss a change: the gap is drawn as Unexplained, never folded in",
    waterfall(
      "arr_unexplained",
      "Reactivations are not tracked as a step yet",
      "arr",
      8_421_600,
      ARR_STEPS,
      10_512_300,
    ),
  ),
  variant(
    "waterfall-lower-is-better",
    "Lower is better: solved tickets are good news",
    waterfall(
      "ticket_backlog",
      "The support backlog fell by 289 tickets in Q3",
      "open_tickets",
      1_284,
      [
        ["tickets_opened", 3_912],
        ["tickets_solved", -4_105],
        ["tickets_merged", -96],
      ],
      995,
      { window: Q3 },
    ),
  ),
  variant(
    "waterfall-negative",
    "A balance that crosses zero",
    waterfall(
      "cash_bridge",
      "Cash went negative in October until the credit line was drawn",
      "cash",
      412_000,
      [
        ["collections", 1_286_000],
        ["payroll", -1_174_000],
        ["vendors", -618_000],
        ["financing", 250_000],
      ],
      156_000,
      { window: OCT },
    ),
  ),
  variant(
    "waterfall-narrow",
    "Half-width card with long step names",
    {
      ...waterfall(
        "arr_narrow",
        "Expansion came from seats more than plans",
        "arr",
        8_421_600,
        [
          ["new_arr", 1_942_500],
          ["seat_expansion_arr", 802_100],
          ["plan_upgrade_arr", 316_200],
          ["contraction_arr", -384_900],
          ["churned_arr", -706_400],
        ],
        10_391_100,
      ),
      span: 6,
    },
    {
      ...waterfall("arr_narrow_twin", "ARR this year", "arr", 8_421_600, ARR_STEPS, 10_391_100),
      span: 6,
    },
  ),
  variant(
    "waterfall-neutral",
    "Neutral metric: steps in one colour that does not judge, and a zero step as a tick",
    waterfall(
      "headcount_bridge",
      "Headcount grew by 14 in Q3",
      "headcount",
      212,
      [
        ["hires", 31],
        ["departures", -17],
        ["transfers", 0],
      ],
      226,
      { window: Q3 },
    ),
  ),
  variant(
    "waterfall-many-steps",
    "Ten steps, the most a waterfall takes, full width and half width",
    waterfall("cash_lines", "Cash by line this year", "cash", 2_480_000, CASH_LINES, 2_143_000),
    {
      ...waterfall("cash_lines_half", "Cash by line", "cash", 2_480_000, CASH_LINES, 2_143_000),
      span: 6,
    },
  ),
  variant(
    "waterfall-all-time",
    "All time: the bridge starts at zero, before the first change",
    waterfall(
      "arr_all_time",
      undefined,
      "arr",
      0,
      [
        ["new_arr", 14_806_200],
        ["expansion_arr", 3_402_700],
        ["contraction_arr", -1_210_400],
        ["churned_arr", -6_607_400],
      ],
      10_391_100,
      { window: null },
    ),
  ),
  variant(
    "waterfall-no-opening",
    "No value at the start of the period: the data begins inside it",
    waterfall("arr_late", "ARR this year", "arr", null, ARR_STEPS, 10_391_100),
  ),
  variant(
    "waterfall-empty",
    "No data in the period",
    waterfall(
      "arr_empty",
      "ARR this year",
      "arr",
      null,
      ARR_STEPS.map(([m]) => [m, null]),
      null,
      { window: null, empty: "no_data" },
    ),
  ),
];
