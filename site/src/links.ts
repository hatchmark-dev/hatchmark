const base = import.meta.env.BASE_URL.replace(/\/?$/, "/");

export const url = (path = ""): string => `${base}${path.replace(/^\//, "")}`;

export const GITHUB = "https://github.com/superheavy-dev/hatchmark";

export const LINKS = {
  docs: url("docs/"),
  quickstart: url("docs/quickstart/"),
  examples: url("#examples"),
  benchmark: url("#fast"),
  waitlist: url("#waitlist"),
  github: GITHUB,
  changelog: `${GITHUB}/releases`,
  license: `${GITHUB}/blob/main/LICENSE`,
};
