import type { BlockPayload } from "../../hatchmark/src/render/payload.js";

/** Loads the drawing code a bundle left out for a payload; a bundle that carries all of it has none to load. */
export async function loadDrawing(_payload: BlockPayload): Promise<void> {}
