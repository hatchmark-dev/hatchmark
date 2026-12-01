import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { type PublishedRelease, releaseImageTags } from "./release-image-tags.ts";

export interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  dir: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export function publishOrder(names: readonly string[], workspace: readonly Manifest[]): Manifest[] {
  if (names.length === 0) throw new Error("NPM_PACKAGES names no package to publish.");
  const byName = new Map(workspace.map((pkg) => [pkg.name, pkg]));
  const listed = names.map((name) => {
    const pkg = byName.get(name);
    if (!pkg) throw new Error(`"${name}" is not a package in this workspace.`);
    if (pkg.private) throw new Error(`"${name}" is private, so it can't be published.`);
    return pkg;
  });
  const internalDeps = (pkg: Manifest) =>
    Object.keys({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
      ...pkg.optionalDependencies,
    }).filter((dep) => byName.has(dep));
  for (const pkg of listed) {
    for (const dep of internalDeps(pkg)) {
      if (!names.includes(dep)) {
        throw new Error(
          `"${pkg.name}" depends on "${dep}", so "${dep}" must be published with it.`,
        );
      }
    }
  }
  const order: Manifest[] = [];
  const visiting = new Set<string>();
  const visit = (pkg: Manifest) => {
    if (order.includes(pkg)) return;
    if (visiting.has(pkg.name)) throw new Error(`"${pkg.name}" is part of a dependency cycle.`);
    visiting.add(pkg.name);
    for (const dep of internalDeps(pkg)) visit(byName.get(dep) as Manifest);
    order.push(pkg);
  };
  for (const pkg of listed) visit(pkg);
  return order;
}

export function releaseVersion(packages: readonly Manifest[], releaseTag: string): string {
  const version = releaseTag ? releaseTag.replace(/^v/, "") : (packages[0]?.version ?? "");
  for (const pkg of packages) {
    if (pkg.version !== version) {
      throw new Error(
        `"${pkg.name}" is at ${pkg.version}, but the release publishes ${version}: every package goes out at one version.`,
      );
    }
  }
  if (releaseTag && releaseTag !== `v${version}`) {
    throw new Error(`The release tag "${releaseTag}" must be v${version}.`);
  }
  return version;
}

const versionCore = (version: string): [number, number, number] | undefined => {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+]|$)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
};

export function distTag(
  version: string,
  prerelease: boolean,
  published: readonly PublishedRelease[],
  registryLatest?: string,
): string {
  if (prerelease || version.includes("-")) return "next";
  const core = versionCore(version);
  const current = registryLatest ? versionCore(registryLatest) : undefined;
  const behindRegistry =
    core && current && (current[0] - core[0] || current[1] - core[1] || current[2] - core[2]) > 0;
  if (
    !behindRegistry &&
    releaseImageTags({ tag: `v${version}`, prerelease }, version, published).includes("latest")
  ) {
    return "latest";
  }
  const [major, minor] = version.split(".");
  return `latest-${major}.${minor}`;
}

function workspaceManifests(root: string): Manifest[] {
  const packages = path.join(root, "packages");
  return readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = path.join(packages, entry.name);
      return {
        ...JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")),
        dir,
      } as Manifest;
    });
}

function registryState(
  name: string,
): { versions: string[]; latest: string | undefined } | undefined {
  try {
    const view: { versions: string | string[]; "dist-tags"?: Record<string, string> } = JSON.parse(
      execFileSync("npm", ["view", name, "versions", "dist-tags", "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    return { versions: [view.versions].flat(), latest: view["dist-tags"]?.latest };
  } catch (error) {
    if (String((error as { stderr?: unknown }).stderr).includes("E404")) return undefined;
    throw error;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const dryRun = process.argv.includes("--dry-run");
  const packages = publishOrder(
    (process.env.NPM_PACKAGES ?? "").split(/\s+/).filter(Boolean),
    workspaceManifests(path.resolve(import.meta.dirname, "..")),
  );
  const version = releaseVersion(packages, process.env.RELEASE_TAG ?? "");
  const published = (process.env.PUBLISHED_RELEASES ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PublishedRelease);
  if (!process.env.RELEASE_TAG) {
    published.push({ tag_name: `v${version}`, draft: false, prerelease: false });
  }
  const prerelease = process.env.RELEASE_PRERELEASE === "true";
  const onRegistry = new Map(packages.map((pkg) => [pkg.name, registryState(pkg.name)]));
  const unpublished = packages.filter((pkg) => !onRegistry.get(pkg.name));
  if (unpublished.length > 0) {
    const message = `${unpublished.map((pkg) => pkg.name).join(", ")} not on the registry yet, and trusted publishing can only publish a package that exists: publish a first version by hand and add this workflow as its trusted publisher.`;
    if (!dryRun) throw new Error(message);
    console.log(message);
  }
  for (const pkg of packages) {
    const registry = onRegistry.get(pkg.name);
    const tag = distTag(version, prerelease, published, registry?.latest);
    console.log(
      `${pkg.name}@${version} goes under the "${tag}" dist-tag${dryRun ? " (dry run)" : ""}.`,
    );
    const onNpm = registry?.versions.includes(version) ?? false;
    if (onNpm && !dryRun) {
      console.log(`${pkg.name}@${version} is already on the registry; skipping it.`);
      continue;
    }
    if (onNpm) {
      console.log(`${pkg.name}@${version} is already on the registry; a release would skip it.`);
    }
    execFileSync(
      "pnpm",
      [
        "publish",
        "--access",
        "public",
        "--no-git-checks",
        "--tag",
        tag,
        dryRun ? "--dry-run" : "--provenance",
      ],
      { cwd: pkg.dir, stdio: "inherit" },
    );
  }
}
