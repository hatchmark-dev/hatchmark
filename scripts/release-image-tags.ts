import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(
  String.raw`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-${IDENTIFIER}(?:\.${IDENTIFIER})*)?$`,
);
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_TAG_LENGTH = 128;

export interface Release {
  tag: string;
  prerelease: boolean;
}

export interface PublishedRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
}

type Core = [number, number, number];

function stableCore(version: string): Core | undefined {
  const match = STABLE.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compare(a: Core, b: Core): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function releaseImageTags(
  release: Release,
  packageVersion: string,
  published: readonly PublishedRelease[],
): string[] {
  if (!SEMVER.test(packageVersion) || packageVersion.length > MAX_TAG_LENGTH) {
    throw new Error(
      `The package version "${packageVersion}" is not a semantic version without build metadata, so it can't be an image tag.`,
    );
  }
  if (release.tag !== `v${packageVersion}`) {
    throw new Error(
      `The release tag "${release.tag}" must be v${packageVersion}, the package version.`,
    );
  }
  const stableReleases = published.filter(({ draft, prerelease }) => !draft && !prerelease);
  const core = stableCore(packageVersion);
  const isStable =
    !release.prerelease && stableReleases.some(({ tag_name }) => tag_name === release.tag);
  if (!core || !isStable) return [packageVersion];
  const stable = stableReleases.flatMap(({ tag_name }) => {
    const other = tag_name.startsWith("v") ? stableCore(tag_name.slice(1)) : undefined;
    return other ? [other] : [];
  });
  const tags = [packageVersion];
  const sameMinor = stable.filter((other) => other[0] === core[0] && other[1] === core[1]);
  if (sameMinor.every((other) => compare(other, core) <= 0)) tags.push(`${core[0]}.${core[1]}`);
  if (stable.every((other) => compare(other, core) <= 0)) tags.push("latest");
  return tags;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const manifest = path.resolve(import.meta.dirname, "../packages/hatchmark/package.json");
  const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
  const tags = releaseImageTags(
    {
      tag: process.env.RELEASE_TAG ?? "",
      prerelease: process.env.RELEASE_PRERELEASE === "true",
    },
    version,
    (process.env.PUBLISHED_RELEASES ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as PublishedRelease),
  );
  console.log(tags.join("\n"));
}
