import { type GroupDirection, HEIGHT_PRESETS } from "@hatchmark/render/spec/layout.js";
import { titleReferences } from "@hatchmark/render/spec/text.js";
import { z } from "zod";
import {
  columnName,
  comparison,
  customIssue,
  type Grain,
  grainOptions,
  grainSchema,
  identifier,
  isoDay,
  rangeSchema,
  scalar,
  schemaRef,
} from "./common.js";
import {
  BAR_LIST_DEFAULT_LIMIT,
  FACET_PANELS,
  GEOGRAPHIES,
  GROUP_MAX_COUNT,
  GROUP_MAX_SIZE,
  MAP_DEFAULT_CLASSES,
  MAP_MAX_CLASSES,
  MAP_MAX_VALUES,
  MAP_MIN_CLASSES,
  MAP_SCALE_TYPES,
  PIE_DEFAULT_LIMIT,
} from "./units.js";

const blockCommon = {
  id: identifier.optional().meta({
    description:
      "Stable block id. Defaults to <type>_<index>; set it to keep links and caches across reorders.",
  }),
  title: z.string().optional().meta({
    description:
      "Card title; state the finding. {{metric}} inserts the metric's current value under the page's filters, as in a text block, so the finding stays true when a reader changes them; {{metric.previous}}, {{metric.change}} and {{metric.change_pct}} insert its comparison.",
  }),
  span: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .meta({ description: "Width in a 12-column grid." }),
};

const subtitle = z
  .union([z.literal(false), z.string().regex(/\S/).trim()])
  .optional()
  .meta({
    description:
      "Overrides the auto-generated card subtitle. Set to false to omit it, or to a string to show custom text.",
  });

const height = z.enum(HEIGHT_PRESETS).optional().meta({
  description:
    'Card height: "compact", "default" or "tall". The theme sets the pixels for desktop and phone; there are no pixel heights. Charts side by side in a grid row are drawn at the tallest preset among them.',
});

const metricName = identifier.meta({ description: "A metric name, the file name under metrics/." });
const metricList = z.array(metricName).min(1).max(8);
const sort = z
  .strictObject({
    by: z.string().min(1).meta({ description: "A metric name or a column in by." }),
    order: z.enum(["asc", "desc"]),
  })
  .meta({ id: "Sort" });

const target = identifier.optional().meta({
  description:
    "A target id from the targets of the block's metric (with several metrics, the first that defines it). The block's data then carries the target's values; see Targets in docs/reference/metrics.md.",
});

const kpiBlock = z
  .strictObject({
    ...blockCommon,
    type: z.literal("kpi"),
    height: height.meta({
      description:
        'Size of the figure and sparkline: "compact", "default" or "tall". KPIs in one strip are drawn at the tallest preset among them.',
    }),
    metric: metricName,
    compare: comparison
      .optional()
      .meta({ description: "Defaults to the dashboard period's compare." }),
    sparkline: z.boolean().optional(),
    target,
  })
  .meta({ id: "KpiBlock" });

const edges = z.enum(["snap", "clip"]).meta({
  description:
    'Where the first bucket starts. "snap" (default) starts the window at the start of the bucket it falls in, so the first bucket is whole; "clip" keeps the window start and marks the first bucket partial.',
});
const incomplete = z.enum(["mark", "hide", "show"]).meta({
  description:
    'Buckets the data doesn\'t fully cover. "mark" (default) lists them in each series\' partial; "hide" leaves them out; "show" draws them as complete buckets (check warns with HM4014 for a flow metric).',
});

const groupsField = z
  .array(
    z
      .strictObject({
        label: z.string().min(1).meta({
          description:
            "The group's name in the key, the tooltip and the data table, such as Revenue.",
        }),
        series: z
          .array(z.union([z.string().min(1), z.number(), z.boolean()]))
          .min(2)
          .meta({
            description: `Series that belong together, lead series first. Each is a metric name from metrics or, with split, a split value as the chart labels it. At most ${GROUP_MAX_SIZE}.`,
          }),
      })
      .meta({ id: "SeriesGroup" }),
  )
  .min(1)
  .optional()
  .meta({
    description: `Series that belong together, such as actual, target and forecast of one metric. A group shares one hue and steps through its lightness in the order listed; ungrouped series keep their usual colours. At most ${GROUP_MAX_COUNT} groups, and a series belongs to one group only.`,
  });

const splitOrderField = z
  .array(z.union([z.string().min(1), z.number(), z.boolean()]))
  .min(1)
  .optional()
  .meta({
    description:
      "With split: split values in the order the chart stacks and keys them, first at the bottom of a stack, each as the chart labels it, such as [Coal, Natural gas, Nuclear, Wind, Solar]. Values left out follow, largest first. Default: largest first.",
  });

const facetField = columnName.optional().meta({
  description: `Column that repeats the chart once per value, as a grid of small panels on shared scales, largest first. Up to ${FACET_PANELS} panels; past that the ${FACET_PANELS - 1} largest show and the rest share one Other panel.`,
});

function facetRules(
  b: {
    facet?: string | undefined;
    split?: string | undefined;
    by?: string | undefined;
    grains?: Grain[] | undefined;
    target?: string | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (b.facet === undefined) return;
  for (const key of ["split", "by"] as const) {
    if (b[key] === undefined || b[key] !== b.facet) continue;
    ctx.addIssue(
      customIssue(
        "HM3007",
        ["facet"],
        `facet repeats the chart per value of "${b.facet}", which is already its ${key}; facet by another column`,
      ),
    );
  }
  for (const key of ["grains", "target"] as const) {
    if (b[key] === undefined) continue;
    ctx.addIssue(
      customIssue(
        "HM3007",
        [key],
        `a faceted chart does not take "${key}" yet; remove "${key}", or remove "facet"`,
      ),
    );
  }
}

export const ANNOTATION_MAX = 20;

const annotation = z
  .strictObject({
    date: isoDay.optional().meta({ description: "The day marked, such as 2026-11-27." }),
    from: isoDay.optional().meta({ description: "First day of a marked span, inclusive." }),
    to: isoDay.optional().meta({ description: "Last day of a marked span, inclusive." }),
    label: z.string().min(1).max(60).meta({
      description: "Short text drawn beside the mark, such as Black Friday or Recession.",
    }),
    description: z.string().min(1).max(280).optional().meta({
      description:
        "A sentence the tooltip, the keyboard readout and the screen-reader text add to the label.",
    }),
  })
  .superRefine((a, ctx) => {
    const span = a.from !== undefined || a.to !== undefined;
    if (a.date !== undefined && span) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["date"],
          'use "date" for one day or "from" and "to" for a span, not both',
        ),
      );
    } else if (a.date === undefined && !span) {
      ctx.addIssue(
        customIssue(
          "HM3001",
          ["date"],
          'an annotation needs "date", or "from" and "to" for a span',
        ),
      );
    } else if (span && (a.from === undefined || a.to === undefined)) {
      const missing = a.from === undefined ? "from" : "to";
      ctx.addIssue(
        customIssue("HM3001", [missing], `a span needs both "from" and "to"; add "${missing}"`),
      );
    } else if (a.from !== undefined && a.to !== undefined && a.from > a.to) {
      ctx.addIssue(customIssue("HM3007", ["to"], `"to" (${a.to}) is before "from" (${a.from})`));
    }
  })
  .meta({
    id: "Annotation",
    oneOf: [
      { required: ["date"], not: { anyOf: [{ required: ["from"] }, { required: ["to"] }] } },
      { required: ["from", "to"], not: { required: ["date"] } },
    ],
  });

const annotationsField = z
  .array(annotation)
  .min(1)
  .max(ANNOTATION_MAX)
  .optional()
  .meta({
    description: `Dates or spans of dates to mark on the time axis, such as a holiday, a launch or a recession: a dashed rule for a day, a shaded band for a span, each labelled above the plot. Marks outside the shown window are left out. At most ${ANNOTATION_MAX}.`,
  });

const timeSeriesFields = {
  ...blockCommon,
  subtitle,
  height,
  metrics: metricList,
  grain: grainSchema,
  grains: grainsField(),
  edges: edges.optional(),
  incomplete: incomplete.optional(),
  split: columnName.optional().meta({ description: "Column that splits one metric into series." }),
  split_order: splitOrderField,
  groups: groupsField,
  target,
  facet: facetField,
  annotations: annotationsField,
};

function grainsField() {
  return grainOptions.optional().meta({
    description:
      "Grains the card switches between, such as [week, month, quarter]. grain is the default and must be one of them. A grain filter drives every block that lists its chosen grain.",
  });
}

function grainInGrains(
  b: { grain?: Grain | undefined; grains?: Grain[] | undefined },
  ctx: z.RefinementCtx,
): void {
  if (b.grains === undefined) return;
  if (b.grain === undefined) {
    ctx.addIssue(
      customIssue(
        "HM3007",
        ["grains"],
        'grains switches time buckets; use it with "grain", not "by"',
      ),
    );
  }
}

function oneMetricWhenSplit(
  b: { metrics: string[]; split?: string | undefined; split_order?: unknown[] | undefined },
  ctx: z.RefinementCtx,
): void {
  if (b.split === undefined && b.split_order !== undefined) {
    ctx.addIssue(
      customIssue(
        "HM3007",
        ["split_order"],
        "split_order orders the values of split; add split, or list metrics in the order to show them",
      ),
    );
  }
  if (b.split !== undefined && b.metrics.length > 1) {
    ctx.addIssue(
      customIssue(
        "HM3007",
        ["split"],
        "split works with exactly one metric; remove split or keep one metric",
      ),
    );
  }
}

const stackField = z
  .union([z.boolean(), z.literal("percent")])
  .optional()
  .meta({
    description:
      'true stacks the series on each other; "percent" stacks them to 100%, so each shows its share of the total. Stacking needs metrics that add up (sums and counts) in the same unit.',
  });

const lineBlock = z
  .strictObject({ ...timeSeriesFields, type: z.literal("line") })
  .superRefine(oneMetricWhenSplit)
  .superRefine(grainInGrains)
  .superRefine(facetRules)
  .meta({ id: "LineBlock", dependentRequired: { split_order: ["split"] } });

const areaBlock = z
  .strictObject({ ...timeSeriesFields, type: z.literal("area"), stack: stackField })
  .superRefine(oneMetricWhenSplit)
  .superRefine(grainInGrains)
  .superRefine(facetRules)
  .meta({ id: "AreaBlock", dependentRequired: { split_order: ["split"] } });

const barBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("bar"),
    height,
    metrics: metricList,
    by: columnName.optional().meta({
      description:
        "Category column on the axis. Use either by or grain, or neither with split for one bar of shares.",
    }),
    grain: grainSchema
      .optional()
      .meta({ description: "Time buckets on the axis. Use either by or grain." }),
    grains: grainsField(),
    edges: edges.optional().meta({ description: "With grain only. Defaults to snap." }),
    incomplete: incomplete.optional().meta({ description: "With grain only. Defaults to mark." }),
    split: columnName.optional().meta({
      description:
        "Column that splits one metric into series. Without by or grain, the block is one bar stacked to 100% with a key of values and shares.",
    }),
    split_order: splitOrderField,
    groups: groupsField,
    stack: stackField,
    orientation: z.enum(["vertical", "horizontal"]).optional(),
    sort: sort.optional(),
    limit: z.number().int().min(1).max(100).optional(),
    target,
    facet: facetField,
    annotations: annotationsField,
  })
  .superRefine((b, ctx) => {
    if (b.by !== undefined && b.grain !== undefined) {
      ctx.addIssue(customIssue("HM3007", ["grain"], 'use either "by" or "grain", not both'));
    }
    if (b.by === undefined && b.grain === undefined && b.split === undefined) {
      ctx.addIssue(
        customIssue(
          "HM3001",
          ["by"],
          'a bar block needs "by" (a column), "grain" (time buckets), or "split" alone for one bar of shares',
        ),
      );
    }
    if (b.by === undefined && b.grain === undefined && b.split !== undefined) {
      for (const key of ["orientation", "sort", "limit", "target", "facet"] as const) {
        if (b[key] === undefined) continue;
        ctx.addIssue(
          customIssue(
            "HM3007",
            [key],
            `a bar with "split" and no "by" or "grain" is one bar of shares; remove "${key}", or add "by" for a bar per category`,
          ),
        );
      }
      if (b.stack !== undefined && b.stack !== "percent") {
        ctx.addIssue(
          customIssue(
            "HM3007",
            ["stack"],
            'a bar with "split" and no "by" or "grain" always stacks to 100%; remove "stack" or set it to "percent"',
          ),
        );
      }
    }
    if (b.annotations !== undefined && (b.grain === undefined || b.orientation === "horizontal")) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["annotations"],
          b.grain === undefined
            ? 'annotations mark dates on a time axis; use them with "grain", not "by"'
            : 'annotations mark dates on a time axis drawn across; remove "orientation: horizontal" or the annotations',
        ),
      );
    }
    if (b.grain === undefined) {
      for (const key of ["edges", "incomplete"] as const) {
        if (b[key] === undefined) continue;
        ctx.addIssue(
          customIssue(
            "HM3007",
            [key],
            `"${key}" shapes time buckets; use it with "grain", not "by"`,
          ),
        );
      }
    }
    if (b.grain !== undefined) {
      for (const key of ["sort", "limit"] as const) {
        if (b[key] === undefined) continue;
        ctx.addIssue(
          customIssue(
            "HM3007",
            [key],
            `a time bar shows every bucket in order; remove "${key}", or use "by" for categories`,
          ),
        );
      }
    }
    oneMetricWhenSplit(b, ctx);
    grainInGrains(b, ctx);
    facetRules(b, ctx);
  })
  .meta({
    id: "BarBlock",
    dependentRequired: { split_order: ["split"] },
    allOf: [
      {
        if: { not: { required: ["grain"] } },
        // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a thenable
        then: {
          not: {
            anyOf: [
              { required: ["edges"] },
              { required: ["incomplete"] },
              { required: ["annotations"] },
            ],
          },
        },
      },
      {
        if: { required: ["orientation"], properties: { orientation: { const: "horizontal" } } },
        // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a thenable
        then: { not: { required: ["annotations"] } },
      },
    ],
  });

export { PIE_DEFAULT_LIMIT };
/** More slices than this get HM5010: the angles become too thin to compare. */
export const PIE_READABLE_LIMIT = 6;

const pieFields = {
  ...blockCommon,
  subtitle,
  height,
  metric: metricName.meta({
    description: "A part-of-whole metric: a sum or a count, whose slices add up to its total.",
  }),
  by: columnName.meta({ description: "Category column: one slice per value." }),
  limit: z
    .number()
    .int()
    .min(1)
    .max(12)
    .optional()
    .meta({
      description: `Largest slices shown; the rest are grouped into one "Other" slice. Default ${PIE_DEFAULT_LIMIT}; more than ${PIE_READABLE_LIMIT} gets warning HM5010.`,
    }),
};

const pieBlock = z
  .strictObject({ ...pieFields, type: z.literal("pie") })
  .meta({ id: "PieBlock", description: "Shares of a whole, as a pie." });

const donutBlock = z
  .strictObject({ ...pieFields, type: z.literal("donut") })
  .meta({ id: "DonutBlock", description: "Shares of a whole, as a ring with the total inside." });

const barListBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("bar_list"),
    metric: metricName,
    by: columnName,
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .meta({
        description: `Categories shown, in order; the card says how many more there are. Default ${BAR_LIST_DEFAULT_LIMIT}.`,
      }),
    order: z
      .enum(["asc", "desc"])
      .optional()
      .meta({ description: "desc (default) lists the highest value first, asc the lowest." }),
  })
  .meta({
    id: "BarListBlock",
    description: "One metric by category as a ranked list with a bar on each row.",
  });

const tableBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("table"),
    height: height.meta({
      description:
        'Height of the scroll area: "compact", "default" or "tall". A table with a height scrolls inside its card past that many rows; with overflow: page it grows instead and height has no effect (HM2031).',
    }),
    by: z
      .array(columnName)
      .min(1)
      .max(3)
      .meta({ description: "Grouping columns, outermost first." }),
    metrics: z.array(metricName).min(1).max(12),
    totals: z
      .boolean()
      .optional()
      .meta({ description: "Total row, recomputed from rows (not summed). Default true." }),
    percentOfTotal: z.array(metricName).optional().meta({
      description: "Metrics that also show their share of the total. Additive metrics only.",
    }),
    sort: sort.optional(),
    limit: z.number().int().min(1).max(1000).optional().meta({
      description:
        "Rows kept, after sort. With subtotals, rows kept in each innermost group. rowsPerPage splits the kept rows into pages.",
    }),
    rowsPerPage: z.number().int().min(5).max(100).optional().meta({
      description:
        "Split the rows into pages of this many, with Previous and Next under the table. Subtotal rows don't count and repeat at the top of a page that continues their group. The total row, sorting and Download CSV cover every page.",
    }),
    search: z.boolean().optional().meta({
      description:
        "A search box that keeps the rows whose group values contain the text, ignoring case and accents. With subtotals, a group's name keeps all its rows. The total row still covers every row. Default false.",
    }),
    other: z.boolean().optional().meta({
      description:
        'With limit: fold the rows past the limit into one "Other" row, recomputed from those rows.',
    }),
    subtotals: z.boolean().optional().meta({
      description:
        "A subtotal row for every group of each outer by column, recomputed from rows (not summed). Needs two or more by columns.",
    }),
    bars: z.array(metricName).optional().meta({
      description: "Metrics that draw a bar in their cells, scaled across the rows shown.",
    }),
    overflow: z.enum(["page", "scroll"]).optional().meta({
      description:
        'How a table past 15 rows fits: "page" grows with the page, its header and total pinned to the screen edges; "scroll" scrolls inside its card. Default: "page" when the table is alone in its grid row, else "scroll".',
    }),
  })
  .superRefine((b, ctx) => {
    if (b.other === true && b.limit === undefined) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["other"],
          'other folds the rows past "limit" into one row; set "limit", or remove "other"',
        ),
      );
    }
    if (b.subtotals === true && b.by.length < 2) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["subtotals"],
          'subtotals group rows by the outer by columns; add a second column to "by", or remove "subtotals" (the total row covers one column)',
        ),
      );
    }
  })
  .meta({ id: "TableBlock" });

const scatterBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("scatter"),
    height,
    x: metricName.meta({ description: "Metric on the horizontal axis." }),
    y: metricName.meta({ description: "Metric on the vertical axis." }),
    by: columnName.meta({ description: "Category column: one point per value." }),
    size: metricName
      .optional()
      .meta({ description: "Metric drawn as the point's area (a bubble chart). Omit for dots." }),
    color: columnName.optional().meta({
      description:
        "Column that colours the points, such as region: one colour per value with a key. Up to 8 colours; past that the values with the fewest points share one grey Other.",
    }),
    limit: z.number().int().min(1).max(5000).optional().meta({
      description:
        "Points kept, largest first (by size, else by y). Default: every category, up to 5,000.",
    }),
  })
  .meta({ id: "ScatterBlock" });

const mapScale = z
  .strictObject({
    type: z.enum(MAP_SCALE_TYPES).optional().meta({
      description:
        '"quantile" (default): each class holds about the same number of regions. "threshold": classes split at your breaks. "linear": classes of equal width between the lowest and highest value.',
    }),
    classes: z
      .number()
      .int()
      .min(MAP_MIN_CLASSES)
      .max(MAP_MAX_CLASSES)
      .optional()
      .meta({
        description: `Number of colour classes, ${MAP_MIN_CLASSES} to ${MAP_MAX_CLASSES}. Default ${MAP_DEFAULT_CLASSES}. With threshold breaks it is breaks + 1 and may be left out.`,
      }),
    breaks: z
      .array(z.number())
      .min(MAP_MIN_CLASSES - 1)
      .max(MAP_MAX_CLASSES - 1)
      .optional()
      .meta({
        description:
          "Class boundaries in the metric's unit, ascending, for type threshold. A value equal to a break falls in the class above it.",
      }),
    midpoint: z.number().optional().meta({
      description:
        "Makes the scale diverging: values below the midpoint take one hue, values above it the other. Use it for change, margin or a gap to a target.",
    }),
  })
  .superRefine((s, ctx) => {
    const type = s.type ?? "quantile";
    if (type === "threshold" && s.breaks === undefined) {
      ctx.addIssue(
        customIssue(
          "HM3001",
          ["breaks"],
          'a threshold scale needs "breaks", such as [10, 20, 30, 40]',
        ),
      );
    }
    if (type !== "threshold" && s.breaks !== undefined) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["breaks"],
          'breaks set the classes of a threshold scale; set type: threshold, or remove "breaks"',
        ),
      );
    }
    if (s.breaks !== undefined) {
      if (s.breaks.some((b, i) => i > 0 && b <= (s.breaks?.[i - 1] ?? b))) {
        ctx.addIssue(customIssue("HM3005", ["breaks"], "breaks must be strictly ascending"));
      }
      if (s.classes !== undefined && s.classes !== s.breaks.length + 1) {
        ctx.addIssue(
          customIssue(
            "HM3007",
            ["classes"],
            `${s.breaks.length} breaks make ${s.breaks.length + 1} classes; remove "classes" or set it to ${s.breaks.length + 1}`,
          ),
        );
      }
    }
    const classes = s.breaks ? s.breaks.length + 1 : (s.classes ?? MAP_DEFAULT_CLASSES);
    if (s.midpoint !== undefined && classes < 4) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          [s.breaks ? "breaks" : "classes"],
          "a diverging scale needs at least 4 classes, two on each side of its midpoint",
        ),
      );
    }
    if (type === "quantile" && s.midpoint !== undefined && classes % 2 === 1) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["classes"],
          "a diverging quantile scale splits the regions on each side of the midpoint into the same number of classes, so it needs an even number of classes",
        ),
      );
    }
  })
  .meta({ id: "MapScale" });

const mapBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("map"),
    geo: z.enum(GEOGRAPHIES).meta({
      description:
        'Boundaries to draw: "us-states" (50 states, DC and Puerto Rico), "us-counties" (counties and county equivalents of the 50 states, DC and Puerto Rico, with state lines), "world-countries", or the first-level divisions of a country: "canada-provinces", "uk-nations", "uk-regions" (ITL1), "germany-states", "france-regions", "australia-states", "india-states", "brazil-states", "mexico-states" or "japan-prefectures".',
    }),
    region: columnName.meta({
      description:
        'Column naming the region of each row: a code (ISO 3166 alpha-2, alpha-3 or numeric, ISO 3166-2, USPS, FIPS, a national statistics code; 5-digit FIPS for counties) or a name in English or the local language (for counties with the state, as "Los Angeles County, CA"), matched case- and accent-insensitively.',
    }),
    value: metricName.optional().meta({
      description:
        "Metric that colours each region. A rate, ratio or average reads well on a filled map; a sum or count mostly shows where people are (HM5040). Or a text or yes/no column of the source that has the region column, such as status: each region in its value's colour, one colour per value. Use either value or values.",
    }),
    values: z
      .array(metricName)
      .min(2)
      .max(MAP_MAX_VALUES)
      .optional()
      .meta({
        description: `Metrics the card switches between, such as [payment_volume, auth_rate, chargeback_rate], at most ${MAP_MAX_VALUES}. Each one is drawn with its own scale, key and ranked list; the first is shown first. Use either value or values.`,
      }),
    focus: z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
      .optional()
      .meta({
        description:
          'Countries the map shows, framed to fit them, with the land around them drawn faint for context; world-countries only. A preset ("europe", "south-eastern-asia", "latin-america-and-the-caribbean", "eu27", "mena", and every other UN M49 region and sub-region) or a list of countries as ISO codes or names, such as [SAU, EGY, Morocco]. Rows for countries outside it are left off the map and counted in the match report.',
      }),
    shape: z.enum(["regions", "tiles", "symbols"]).optional().meta({
      description:
        '"regions" (default): the real boundaries. "tiles": one equal tile per state, DC and Puerto Rico, so small states read as clearly as large ones; us-states only. "symbols": the boundaries with a circle on each region whose area is the value, which suits totals such as revenue or orders.',
    }),
    tile: z.enum(["square", "hex"]).optional().meta({
      description:
        'The tile of shape "tiles": "square" (default), the clearest grid for state codes at any width, or "hex", which keeps more neighbours touching.',
    }),
    scale: mapScale.optional(),
    pair: z.enum(["bars", "none"]).optional().meta({
      description:
        '"bars" (default): a ranked bar list beside the map with the same values, below it on narrow cards. "none": the map alone.',
    }),
    missing: z.enum(["hatch"]).optional().meta({
      description: 'How regions without a value are drawn: "hatch" (default).',
    }),
  })
  .superRefine((b, ctx) => {
    if ((b.value === undefined) === (b.values === undefined)) {
      ctx.addIssue(
        b.value === undefined
          ? customIssue(
              "HM3001",
              ["value"],
              'a map block needs "value" (one metric) or "values" (metrics to switch between)',
            )
          : customIssue("HM3007", ["values"], 'use either "value" or "values", not both'),
      );
    }
    const repeated = b.values?.findIndex((m, i) => b.values?.indexOf(m) !== i) ?? -1;
    if (repeated >= 0) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["values", repeated],
          `values lists "${b.values?.[repeated]}" twice; list each metric once`,
        ),
      );
    }
    if (b.values === undefined || b.scale === undefined) return;
    for (const key of ["breaks", "midpoint"] as const) {
      if (b.scale[key] === undefined) continue;
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["scale", key],
          `"${key}" is in one metric's unit, but values switches between metrics; remove "${key}", or map one metric with "value"`,
        ),
      );
    }
  })
  .meta({
    id: "MapBlock",
    description:
      "A filled (choropleth) or proportional symbol map of one metric by region, or of several metrics the card switches between.",
    oneOf: [{ required: ["value"] }, { required: ["values"] }],
  });

/** Aggregates a cohort grid follows per entity: each adds a cohort's rows over a period. */
export const COHORT_AGGREGATES: ReadonlySet<string> = new Set(["sum", "count", "count_distinct"]);

const cohortBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("cohort"),
    metric: metricName.meta({
      description:
        "An aggregate metric with a time column: count_distinct of the entity (such as active customers) shows the share of each cohort still active; a sum or count (such as revenue) shows each period's value as a share of the cohort's first period.",
    }),
    entity: columnName.optional().meta({
      description:
        "Column that identifies who is followed, such as customer_id. Each entity joins the cohort of the first period it has a row in. Defaults to the metric's column when the metric is a count_distinct.",
    }),
    grain: grainSchema.optional().meta({
      description:
        'Period of the cohorts and of the columns after them, such as "week" or "quarter". Default month.',
    }),
  })
  .meta({
    id: "CohortBlock",
    description:
      "A retention grid: entities grouped by the first period they appear in, with the share each cohort keeps in every later period. Cohorts are the whole periods of the dashboard's period.range in which someone first appears (a period filter does not move the grid), and periods the data does not fully cover are marked.",
  });

/** At most this many steps: past it the bars get too thin to label. */
export const WATERFALL_MAX_STEPS = 10;

const waterfallBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("waterfall"),
    height,
    metric: metricName.meta({
      description:
        "A point-in-time metric that adds up, such as ARR read from a daily snapshot table with over_time: last: the first bar is its value at the start of the period, the last its value at the end, both computed from the data.",
    }),
    steps: z
      .array(metricName)
      .min(1)
      .max(WATERFALL_MAX_STEPS)
      .meta({
        description: `Flow metrics over the period that move the metric, in order, such as [new_arr, expansion_arr, contraction_arr, churned_arr]. Each is drawn with the sign its value has, so a loss is a metric whose value is negative, such as a SQL metric -sum(amount) with additive: true over a churn amount stored as positive. At most ${WATERFALL_MAX_STEPS}.`,
      }),
  })
  .superRefine((b, ctx) => {
    b.steps.forEach((step, i) => {
      if (step === b.metric) {
        ctx.addIssue(
          customIssue(
            "HM3007",
            ["steps", i],
            `"${step}" is the metric the waterfall bridges; steps are the changes that move it`,
          ),
        );
      } else if (b.steps.indexOf(step) !== i) {
        ctx.addIssue(
          customIssue("HM3007", ["steps", i], `steps lists "${step}" twice; list each metric once`),
        );
      }
    });
  })
  .meta({
    id: "WaterfallBlock",
    description:
      "How a metric got from its value at the start of the period to its value at the end, one bar per change.",
  });

/** At most this many steps: past it the rows stop reading as one path. */
export const FUNNEL_MAX_STEPS = 8;

const funnelBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("funnel"),
    steps: z
      .array(metricName)
      .min(2)
      .max(FUNNEL_MAX_STEPS)
      .meta({
        description: `Aggregate or SQL metrics with a time column that count what reaches each step (a sum, count or distinct count), in the order people pass through them, such as [sessions, product_viewers, carts, checkouts, orders]. Every step is counted on its own over the same window, filters and segments, and each share divides one step's total by the total before it; people are not followed from step to step. The card also shows the share of the first step that reaches the last. Label each metric with a plural noun ("Product viewers"), since the rows read "23.6% of Product viewers". 2 to ${FUNNEL_MAX_STEPS}.`,
      }),
  })
  .superRefine((b, ctx) => {
    b.steps.forEach((step, i) => {
      if (b.steps.indexOf(step) !== i) {
        ctx.addIssue(
          customIssue("HM3007", ["steps", i], `steps lists "${step}" twice; list each metric once`),
        );
      }
    });
  })
  .meta({
    id: "FunnelBlock",
    description:
      "How many reach each step of a path, such as sessions to orders, with the share of each step that reaches the next and of the first that reaches the last.",
  });

/** Rows a heatmap keeps when it sets no limit, and the most it takes. */
export const HEATMAP_DEFAULT_LIMIT = 50;
export const HEATMAP_MAX_LIMIT = 100;

const heatmapBlock = z
  .strictObject({
    ...blockCommon,
    subtitle,
    type: z.literal("heatmap"),
    x: columnName.meta({
      description: "Column across the top: one column of cells per value, such as club or hour.",
    }),
    y: columnName.meta({
      description:
        "Column down the side: one row of cells per value, such as country or weekday. Readers can pick a row to filter the page.",
    }),
    value: z.string().min(1).meta({
      description:
        'What colours each cell: a metric, on a sequential scale whose key shows its classes, or a text or boolean column of the same source as x and y, one colour per value with a key (when a metric and a column share the name, the metric wins). Rows and columns of numbers, dates, weekdays and months keep their natural order; others go by how many cells they fill, then by their own value, darkest first. An aggregate min or max whose every cell is a whole number from 1000 to 2999 reads as a year: it prints as 1958, and with min the earlier years are darker. Cells without rows are hatched as "No data".',
    }),
    limit: z
      .number()
      .int()
      .min(1)
      .max(HEATMAP_MAX_LIMIT)
      .optional()
      .meta({
        description: `Rows kept, in order; the card says how many more there are. Default ${HEATMAP_DEFAULT_LIMIT}.`,
      }),
  })
  .superRefine((b, ctx) => {
    if (b.x.toLowerCase() === b.y.toLowerCase()) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["y"],
          `x and y both name "${b.x}"; put a different column on each axis`,
        ),
      );
    }
    if (
      b.value.toLowerCase() === b.x.toLowerCase() ||
      b.value.toLowerCase() === b.y.toLowerCase()
    ) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["value"],
          `value "${b.value}" is already an axis; colour the cells by a metric or a third column`,
        ),
      );
    }
  })
  .meta({
    id: "HeatmapBlock",
    description:
      "A grid of one column's values down the side by another's across the top, each cell coloured by a metric or a category, such as country by club or weekday by hour.",
  });

const textBlock = z
  .strictObject({
    ...blockCommon,
    type: z.literal("text"),
    markdown: z.string().meta({
      description:
        "Paragraphs, - or 1. lists, **bold** and [links](https://example.com); raw HTML shows as written. {{metric}} inserts the current value in the metric's format; {{metric.previous}}, {{metric.change}} and {{metric.change_pct}} insert the comparison against the dashboard period's compare.",
    }),
    style: z.enum(["note", "lede"]).optional().meta({
      description:
        '"note" (default): notes in body text. "lede": one large headline sentence, the finding of the page, as its first block.',
    }),
  })
  .meta({ id: "TextBlock", description: "Prose with live metric values." });

const leafBlocksSchemas = [
  kpiBlock,
  lineBlock,
  areaBlock,
  barBlock,
  pieBlock,
  donutBlock,
  barListBlock,
  tableBlock,
  scatterBlock,
  mapBlock,
  textBlock,
  cohortBlock,
  waterfallBlock,
  funnelBlock,
  heatmapBlock,
] as const;

export const GROUP_DIRECTIONS = ["row", "column"] as const satisfies readonly GroupDirection[];

const groupDirection = z.enum(GROUP_DIRECTIONS).optional().meta({
  description:
    '"row" (default): the blocks sit side by side and share the width in proportion to their span. "column": the blocks stack, such as a rail of KPIs beside a map. On phones a row stacks, and KPIs in a column become a two-up strip.',
});

function groupRules(
  g: { direction?: GroupDirection | undefined; blocks: readonly { type: string }[] },
  ctx: z.RefinementCtx,
): void {
  if ((g.direction ?? "row") !== "column") return;
  g.blocks.forEach((b, i) => {
    if (b.type !== "table") return;
    ctx.addIssue(
      customIssue(
        "HM3007",
        ["blocks", i],
        "a column group stacks its blocks in one narrow column, too narrow for a table; move the table out of the group, or set direction: row",
      ),
    );
  });
}

const groupBlocksDescription =
  "The blocks in the group, at least 2. Consecutive KPIs form one strip that follows the group's direction.";

const nestedGroupBlock = z
  .strictObject({
    type: z.literal("group"),
    span: blockCommon.span.meta({
      description: "Share of the outer row group's width, relative to the other blocks' spans.",
    }),
    direction: groupDirection,
    blocks: z
      .array(z.discriminatedUnion("type", leafBlocksSchemas))
      .min(2)
      .meta({
        description: `${groupBlocksDescription} A group inside a group holds no further groups.`,
      }),
  })
  .superRefine(groupRules)
  .meta({
    id: "NestedGroupBlock",
    description: "A group inside a group, such as a row of KPIs under a headline figure.",
  });

const groupBlock = z
  .strictObject({
    type: z.literal("group"),
    title: z.string().optional().meta({ description: "Card title, for a group drawn as a card." }),
    span: blockCommon.span,
    direction: groupDirection,
    card: z.boolean().optional().meta({
      description:
        "true (default): one card holds the blocks, divided by hairlines. false: each block keeps its own card and the group only arranges them.",
    }),
    blocks: z
      .array(z.discriminatedUnion("type", [...leafBlocksSchemas, nestedGroupBlock]))
      .min(2)
      .meta({ description: groupBlocksDescription }),
  })
  .superRefine((g, ctx) => {
    groupRules(g, ctx);
    if (titleReferences(g.title).length > 0) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["title"],
          "a group title shows no metric values; put the {{reference}} in the title of one of its blocks",
        ),
      );
    }
    if (g.card === false && g.title !== undefined) {
      ctx.addIssue(
        customIssue(
          "HM3007",
          ["title"],
          'a group with card: false draws no card to hold a title; remove "title", or remove card: false',
        ),
      );
    }
  })
  .meta({
    id: "GroupBlock",
    description:
      "Blocks laid out together in one grid cell, in a row or a column. The group is as tall as the tallest card in its grid row.",
  });

export const blockSchema = z
  .discriminatedUnion("type", [...leafBlocksSchemas, groupBlock])
  .meta({ id: "Block" });
export type Block = z.infer<typeof blockSchema>;
export type BlockType = Block["type"];
export type GroupBlock = Extract<Block, { type: "group" }>;
export type NestedGroupBlock = z.infer<typeof nestedGroupBlock>;
export type LeafBlock = Exclude<Block, { type: "group" }>;

const SELECT_MAX_OPTIONS = 64;

const selectFilterSchema = z.strictObject({
  type: z.literal("select"),
  id: identifier,
  label: z.string().optional(),
  column: columnName.meta({
    description: "Filters every block whose metric table has this column.",
  }),
  options: z.array(scalar).min(1).max(SELECT_MAX_OPTIONS).optional().meta({
    description:
      'The values the reader picks from, in this order, with no "All": every view is filtered to one of them. Default: every value of the column, with "All" first.',
  }),
  multiple: z.boolean().optional().meta({
    description:
      "Let the reader pick any set of values. Build computes every set, so keep it to a few values (HM4025).",
  }),
  default: z
    .union([scalar, z.array(scalar)])
    .optional()
    .meta({
      description:
        "The value the page shows first. Default: the first of options, else no filter (all).",
    }),
});

export const dashboardFilterSchema = z
  .discriminatedUnion("type", [
    selectFilterSchema,
    z.strictObject({
      type: z.literal("period"),
      id: identifier,
      label: z.string().optional(),
      options: z.array(rangeSchema).min(1).max(12).meta({
        description:
          "Presets the reader picks from, such as [{last: 7, unit: day}, {to_date: month}, {last_complete: month}, last_12_months]. Each is computed exactly at build time.",
      }),
      default: rangeSchema.meta({
        description: "The preset the page shows first; one of options.",
      }),
      custom: z.boolean().optional().meta({
        description:
          "Also offer a calendar for any start and end date. Default true. A static build embeds day-grain aggregates for it; set false to offer only the presets and keep the page small (HM5002).",
      }),
    }),
    z.strictObject({
      type: z.literal("grain"),
      id: identifier,
      label: z.string().optional(),
      options: grainOptions.meta({
        description:
          "Grains to switch between. Drives every time-series block whose grains list the chosen grain.",
      }),
      default: grainSchema,
    }),
    z.strictObject({
      type: z.literal("segment"),
      id: identifier,
      label: z.string().optional(),
      segments: z.array(identifier).min(1).max(4).meta({
        description:
          "Segments the reader turns on and off: names of files under segments/. Selected segments combine with AND.",
      }),
      default: z.array(identifier).optional().meta({
        description: "Segments on when the page opens; some of segments. Default: none (all rows).",
      }),
    }),
  ])
  .meta({ id: "DashboardFilter" });
export type DashboardFilter = z.infer<typeof dashboardFilterSchema>;

export const periodSchema = z
  .strictObject({
    asOf: z.union([z.literal("latest_data"), z.literal("latest_common_data"), z.iso.date()]).meta({
      description:
        '"latest_data" (the newest source horizon), "latest_common_data" (the oldest, so every chart ends on the same day) or a fixed YYYY-MM-DD, so builds are reproducible.',
    }),
    range: rangeSchema,
    compare: comparison,
  })
  .meta({
    id: "Period",
    description:
      "Defaults to {asOf: latest_data, range: last_12_months, compare: previous_period}.",
  });
export type Period = z.infer<typeof periodSchema>;

/** Query parameters the dashboard page reads for itself, so no filter may take one as its id. */
export const PAGE_PARAMETERS = ["theme"] as const;

export const DEFAULT_PERIOD: Period = {
  asOf: "latest_data",
  range: "last_12_months",
  compare: "previous_period",
};

export const dashboardSchema = z
  .strictObject({
    $schema: schemaRef.optional(),
    title: z.string().min(1),
    description: z.string().optional(),
    period: periodSchema.optional(),
    filters: z.array(dashboardFilterSchema).optional(),
    blocks: z.array(blockSchema).min(1),
  })
  .meta({ title: "Hatchmark dashboard (dashboards/<name>.yaml)" });
export type Dashboard = z.infer<typeof dashboardSchema>;

const reportPdfSchema = z
  .strictObject({
    paper: z.enum(["letter", "a4"]).optional(),
    landscape: z.boolean().optional(),
  })
  .meta({ description: "How hatchmark render prints the report when no option overrides it." });
export type ReportPdf = z.infer<typeof reportPdfSchema>;

/** The frontmatter of a Markdown report in reports/, with its blocks read from the body. */
export const reportSchema = dashboardSchema.omit({ $schema: true, filters: true }).extend({
  filters: z
    .array(z.discriminatedUnion("type", [selectFilterSchema]))
    .optional()
    .meta({
      description:
        "Select filters. Each control sits above the first block it filters and stays in view while its blocks are on screen.",
    }),
  pdf: reportPdfSchema.optional(),
});

export {
  blockId,
  GEOGRAPHIES,
  type GeographyId,
  groupLayouts,
  leafBlocks,
  MAP_DEFAULT_CLASSES,
  MAP_MAX_VALUES,
  mapValues,
  type PlacedBlock,
} from "./units.js";
