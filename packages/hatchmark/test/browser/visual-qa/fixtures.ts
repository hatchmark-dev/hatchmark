import type { BarData, DashboardData } from "@hatchmark/render/compiler/dashboard-data.js";
import { GALLERY } from "../../../gallery/variants.js";

const MEMBERS: [string, number, number][] = [
  ["Luxembourg", 1_015, 3_412],
  ["Belgium", 742, 1_418],
  ["Lithuania", 241, 1_356],
  ["Latvia", 228, 1_207],
  ["Estonia", 262, 1_105],
  ["Hungary", 179, 1_012],
  ["Croatia", 168, 905],
  ["Slovakia", 211, 868],
  ["Greece", 186, 851],
  ["Malta", 401, 832],
  ["Poland", 165, 812],
  ["Portugal", 210, 788],
  ["Czechia", 232, 749],
  ["Slovenia", 283, 706],
  ["Bulgaria", 116, 684],
  ["Romania", 107, 631],
  ["Cyprus", 291, 517],
  ["Ireland", 449, 362],
  ["Finland", 412, 341],
  ["Spain", 269, 328],
  ["Austria", 395, 297],
  ["Italy", 297, 286],
  ["Denmark", 509, 271],
  ["France", 360, 228],
  ["Sweden", 452, 196],
  ["Netherlands", 459, 189],
  ["Germany", 443, 162],
];

const base = GALLERY.find((v) => v.variant === "bar-horizontal-grouped")?.data as DashboardData;
const euro = { type: "currency", currency: "EUR", decimals: 0 } as const;

const BUDGET: BarData = {
  type: "bar",
  id: "budget",
  title: "Most EU members got back more from the EU budget than they paid in",
  span: 12,
  orientation: "horizontal",
  stack: false,
  axis: { kind: "category", column: "country", categories: MEMBERS.map(([name]) => name) },
  series: [
    {
      key: "received_per_person",
      metric: "received_per_person",
      label: "Received per person",
      values: MEMBERS.map(([, , v]) => v),
    },
    {
      key: "paid_per_person",
      metric: "paid_per_person",
      label: "Paid in per person",
      values: MEMBERS.map(([, v]) => v),
    },
  ],
};

export const CROWDED_GROUPED_BARS: DashboardData = {
  ...base,
  name: "budget",
  title: "EU budget",
  currencies: ["EUR"],
  metrics: {
    ...base.metrics,
    received_per_person: {
      name: "received_per_person",
      label: "Received per person",
      format: euro,
      better: "neutral",
    },
    paid_per_person: {
      name: "paid_per_person",
      label: "Paid in per person",
      format: euro,
      better: "neutral",
    },
  },
  blocks: [BUDGET],
};
