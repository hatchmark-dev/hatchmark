export type Period = "sep" | "oct";

export const FIRST_WEEK = "2025-09-29";

export const PLANS = [
  { name: "Growth", color: "var(--color-c1)" },
  { name: "Enterprise", color: "var(--color-c2)" },
  { name: "Starter", color: "var(--color-c3)" },
];

export const WEEKLY: number[][] = [
  [
    533231, 533793, 545030, 548402, 558516, 561887, 574717, 580000, 601887, 650943, 677358, 660755,
    501509, 460377, 454717, 483019, 476226, 501887, 518868, 541132, 520377, 513585, 513208, 532830,
    536604, 533962, 530189, 547547, 542642, 542264, 553208, 539623, 546415, 550943, 555849, 550189,
    565283, 484906, 561509, 567170, 560377, 561887, 584528, 572075, 587985, 580755, 585660, 594717,
    584151, 589434, 596604, 592075, 597736, 627547, 627925, 636226, 638868,
  ],
  [
    339133, 339490, 346637, 348781, 355214, 357358, 363019, 376604, 388302, 413585, 419623, 417358,
    327547, 296226, 295472, 308302, 310189, 329434, 345283, 346792, 354717, 354340, 387925, 391698,
    393208, 408302, 400377, 403019, 395094, 417358, 401509, 418491, 425660, 412075, 416226, 424528,
    427170, 423774, 423019, 426415, 428679, 434340, 437358, 438113, 442020, 447547, 465283, 449057,
    467925, 451321, 461509, 456226, 479245, 492453, 489811, 512830, 503774,
  ],
  [
    238504, 238755, 243781, 245289, 249813, 251321, 260000, 264528, 280377, 293585, 290189, 303396,
    223774, 209057, 202642, 207170, 216981, 219245, 232453, 223396, 232075, 234717, 230189, 230943,
    232075, 231321, 230943, 236604, 230189, 229057, 235472, 229057, 238491, 233585, 239245, 240000,
    230943, 244151, 233585, 239245, 241132, 237736, 240755, 239245, 244434, 238491, 241887, 242264,
    236981, 248302, 243019, 245283, 253585, 253208, 256981, 258868, 264528,
  ],
];

export const ANNOTATIONS = [
  {
    week: 11,
    label: "Dec 15 · Holiday shipping peak",
    note: "Weekly orders peaked two weeks before Christmas.",
  },
  {
    week: 22,
    label: "Mar 2 · Enterprise repricing (+11%)",
    note: "New Enterprise list prices took effect for renewals.",
  },
  {
    week: 37,
    label: "Jun 15 · Plan migration bug, 1 week",
    note: "Some Growth invoices were delayed by a week and caught up on Jun 22.",
  },
];

export interface Kpi {
  value: string;
  delta: string;
  good: boolean;
  sub: string;
}

export interface PeriodData {
  label: string;
  subtitle: string;
  updated: string;
  lastWeek: number;
  current: string;
  before: string;
  kpis: Kpi[];
  months: string[];
  merchants: number[];
  churn: number[];
  industries: number[];
  shares: number[];
}

export const PERIODS: Record<Period, PeriodData> = {
  sep: {
    label: "September",
    subtitle: "September 2026 compared with August 2026 · USD",
    updated: "Updated Oct 1, 2026, 06:00 UTC",
    lastWeek: 51,
    current: "Aug 3 – Sep 27, 2026",
    before: "Jun 8 – Aug 2, 2026",
    kpis: [
      { value: "$5.58M", delta: "▲ +4.1%", good: true, sub: "vs $5.36M in Aug" },
      { value: "18,940", delta: "▲ +0.4%", good: true, sub: "vs 18,866 in Aug" },
      { value: "$295", delta: "▲ +3.9%", good: true, sub: "vs $284 in Aug" },
      { value: "2.1%", delta: "▲ +0.07 pp", good: false, sub: "vs 2.1% in Aug · lower is better" },
    ],
    months: ["Apr", "May", "Jun", "Jul", "Aug", "Sep"],
    merchants: [17964, 18210, 18455, 18702, 18866, 18940],
    churn: [1.94, 1.97, 2.02, 1.88, 2.06, 2.13],
    industries: [1180000, 910000, 770000, 680000, 550000, 470000, 330000, 690000],
    shares: [21.1, 16.3, 13.8, 12.2, 9.9, 8.4, 5.9, 12.4],
  },
  oct: {
    label: "October",
    subtitle: "October 2026 compared with September 2026 · USD",
    updated: "Updated Nov 1, 2026, 06:00 UTC",
    lastWeek: 56,
    current: "Sep 7 – Nov 1, 2026",
    before: "Jul 13 – Sep 6, 2026",
    kpis: [
      { value: "$6.14M", delta: "▲ +10.0%", good: true, sub: "vs $5.58M in Sep" },
      { value: "18,493", delta: "▼ −2.4%", good: false, sub: "vs 18,940 in Sep" },
      { value: "$332", delta: "▲ +12.5%", good: true, sub: "vs $295 in Sep" },
      { value: "2.4%", delta: "▲ +0.27 pp", good: false, sub: "vs 2.1% in Sep · lower is better" },
    ],
    months: ["May", "Jun", "Jul", "Aug", "Sep", "Oct"],
    merchants: [18210, 18455, 18702, 18866, 18940, 18493],
    churn: [1.97, 2.02, 1.88, 2.06, 2.13, 2.4],
    industries: [1310000, 995000, 848000, 743000, 596000, 510000, 375000, 762000],
    shares: [21.4, 16.2, 13.8, 12.1, 9.7, 8.3, 6.1, 12.4],
  },
};
