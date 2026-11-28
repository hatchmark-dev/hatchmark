import { defineCollection } from "astro:content";
import { docsSchema } from "@astrojs/starlight/schema";
import { hatchmarkDocs } from "./docs-loader.ts";

export const collections = {
  docs: defineCollection({ loader: hatchmarkDocs(), schema: docsSchema() }),
};
