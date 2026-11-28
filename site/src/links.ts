const base = import.meta.env.BASE_URL.replace(/\/?$/, "/");

export const url = (path = ""): string => `${base}${path.replace(/^\//, "")}`;

export const GITHUB = "https://github.com/superheavy-dev/hatchmark";

export const DOCS_URL = `${GITHUB}/tree/main/packages/hatchmark/docs`;

export const LINKS = {
  docs: DOCS_URL,
  quickstart: DOCS_URL,
  examples: url("#examples"),
  benchmark: url("#fast"),
  waitlist: url("waitlist/"),
  github: GITHUB,
  changelog: `${GITHUB}/releases`,
  license: `${GITHUB}/blob/main/LICENSE`,
};
