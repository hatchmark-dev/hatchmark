import type { Filters, Period } from "./url.js";

/**
 * Augmented by the types.d.ts a serve build writes at /api/v1/types.d.ts, which names the build's
 * blocks, the periods each can show and the filters each takes. Without it, any block name,
 * period and filters type-check.
 */
// biome-ignore lint/suspicious/noEmptyInterface: an interface, unlike a type, can be augmented by the generated file
export interface Register {}

/** What the generated types say about one block. */
export interface BlockTypes {
  kind: string;
  height: string;
  period: Period;
  filters: Filters;
}

type Blocks = Register extends { blocks: infer B extends Record<string, BlockTypes> }
  ? B
  : Record<string, BlockTypes>;

/** "<dashboard>.<block id>": one of the build's blocks once its types are registered. */
export type BlockName = keyof Blocks & string;

/** The periods a block's dashboard offers. */
export type PeriodOf<B extends BlockName> = Blocks[B]["period"];

/** The filters a block's dashboard takes, by filter id. */
export type FiltersOf<B extends BlockName> = Blocks[B]["filters"];
