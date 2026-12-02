import type { FunnelData, MetricInfo, Value } from "@hatchmark/render/compiler/dashboard-data.js";
import { dashboard, METRICS, OCT } from "./fixtures.js";
import type { GalleryVariant } from "./variants.js";

const count = (name: string, label: string): MetricInfo => ({
  name,
  label,
  format: { type: "number" },
  better: "up",
});

const STEPS: Record<string, MetricInfo> = Object.fromEntries(
  [
    ["sessions", "Sessions"],
    ["product_viewers", "Product viewers"],
    ["carts", "Carts"],
    ["checkouts", "Checkouts"],
    ["orders", "Orders"],
    ["visitors", "Visitors"],
    ["signups", "Signups"],
    ["activated", "Activated accounts"],
    ["trials", "Trials"],
    ["paid", "Paid subscriptions"],
    ["applicants", "Applicants who finished the eligibility questionnaire"],
    ["verified", "Applicants with a verified identity and proof of address"],
    ["approved", "Applicants approved for a credit line"],
    ["first_purchase", "Cardholders with a first purchase within 30 days"],
    ["app_users", "App users"],
    ["buy_now", "Taps on Buy now"],
    ["shipping", "Shoppers with a shipping address"],
    ["users", "Users"],
    ["referrers", "Referring customers"],
    ["invites", "Invitations sent"],
    ["accepted", "Accepted invitations"],
  ].map(([name, label]) => [name, count(name as string, label as string)]),
);

const divide = (a: Value, b: Value): Value => (a === null || b === null || b === 0 ? null : a / b);

function funnel(
  id: string,
  title: string | undefined,
  steps: [string, Value][],
  extra: Partial<FunnelData> = {},
): FunnelData {
  return {
    type: "funnel",
    id,
    ...(title === undefined ? {} : { title }),
    span: 6,
    steps: steps.map(([metric, value], i) => ({
      metric,
      value,
      ...(i === 0 ? {} : { fromPrevious: divide(value, steps[i - 1]?.[1] ?? null) }),
    })),
    overall: divide(steps.at(-1)?.[1] ?? null, steps[0]?.[1] ?? null),
    window: OCT,
    ...extra,
  };
}

const variant = (name: string, title: string, ...blocks: FunnelData[]): GalleryVariant => ({
  component: "funnel",
  variant: name,
  title,
  data: { ...dashboard(name, title, blocks), metrics: { ...METRICS, ...STEPS } },
});

const CHECKOUT: [string, number][] = [
  ["sessions", 2_461_380],
  ["product_viewers", 1_321_760],
  ["carts", 311_935],
  ["checkouts", 126_840],
  ["orders", 71_402],
];

export const FUNNELS: GalleryVariant[] = [
  variant(
    "funnel-checkout",
    "Funnel: five checkout steps, the largest drop called out",
    funnel("checkout", "Three in four product viewers never add to cart", CHECKOUT),
  ),
  variant(
    "funnel-default-title",
    "Funnel: default title, three steps",
    funnel(
      "signup",
      undefined,
      [
        ["visitors", 184_220],
        ["signups", 9_812],
        ["activated", 4_377],
      ],
      { span: 4 },
    ),
  ),
  variant(
    "funnel-two-steps",
    "Funnel: two steps, one share and nothing to compare it with",
    funnel(
      "trial",
      "Two in five trials convert",
      [
        ["trials", 3_904],
        ["paid", 1_581],
      ],
      { span: 4 },
    ),
  ),
  variant(
    "funnel-long-names",
    "Funnel: long step names wrap onto more lines",
    funnel(
      "credit",
      "Identity checks lose the most applicants",
      [
        ["applicants", 48_302],
        ["verified", 21_774],
        ["approved", 15_906],
        ["first_purchase", 9_288],
      ],
      { span: 4 },
    ),
  ),
  variant(
    "funnel-rise",
    "Funnel: a step larger than the one before shows its share above 100%",
    funnel("buy_now", "Buy now skips the cart", [
      ["app_users", 412_806],
      ["carts", 38_114],
      ["buy_now", 52_390],
      ["shipping", 47_012],
      ["orders", 40_655],
    ]),
  ),
  variant(
    "funnel-above-first",
    "Funnel: a later step larger than the first; bars scale to the largest step",
    funnel(
      "referrals",
      "Each referrer sends almost three invitations",
      [
        ["referrers", 1_204],
        ["invites", 3_412],
        ["accepted", 905],
      ],
      { span: 4 },
    ),
  ),
  variant(
    "funnel-missing",
    "Funnel: a step without a value shows a dash and no share",
    funnel("missing", "Checkout events stopped arriving on Oct 28", [
      ["sessions", 2_461_380],
      ["product_viewers", 1_321_760],
      ["carts", 311_935],
      ["checkouts", null],
      ["orders", 71_402],
    ]),
  ),
  variant(
    "funnel-withheld",
    "Funnel: distinct users on a custom range",
    funnel(
      "users",
      "Users who reach checkout",
      [
        ["users", null],
        ["carts", null],
        ["orders", null],
      ],
      { withheld: { metrics: ["users"] } },
    ),
  ),
  variant(
    "funnel-empty",
    "Funnel: no data in the period",
    funnel(
      "nothing",
      "Checkout funnel",
      CHECKOUT.map(([m]) => [m, null]),
      { empty: "no_data" },
    ),
  ),
  variant(
    "funnel-pair",
    "Funnel: two side by side",
    funnel(
      "desktop",
      "Desktop",
      CHECKOUT.map(([m, v], i) => [m, Math.round(v * (0.38 + i * 0.03))]),
    ),
    funnel(
      "mobile",
      "Mobile",
      CHECKOUT.map(([m, v], i) => [m, Math.round(v * (0.62 - i * 0.05))]),
    ),
  ),
];
