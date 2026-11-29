const base = import.meta.env.BASE_URL.replace(/\/?$/, "/");

export const url = (path = ""): string => `${base}${path.replace(/^\//, "")}`;

export const GITHUB = "https://github.com/hatchmark-dev/hatchmark";

export const DOCS_URL = "https://hatchmark.dev/docs";

export const LINKS = {
  docs: DOCS_URL,
  quickstart: DOCS_URL,
  examples: url("#examples"),
  benchmark: url("#fast"),
  benchmarkMethod: `${DOCS_URL}/benchmark`,
  pricing: url("#pricing"),
  contact: url("contact/"),
  github: GITHUB,
  changelog: `${GITHUB}/releases`,
  license: `${GITHUB}/blob/main/LICENSE`,
};
