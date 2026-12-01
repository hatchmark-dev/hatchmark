import { describe, expect, it } from "vitest";
import { distTag, type Manifest, publishOrder, releaseVersion } from "./npm-publish.ts";

const pkg = (name: string, extra: Partial<Manifest> = {}): Manifest => ({
  name,
  version: "0.1.0",
  dir: `/packages/${name}`,
  ...extra,
});
const engine = pkg("hatchmark");
const elements = pkg("@hatchmark/elements");
const react = pkg("@hatchmark/react", { dependencies: { "@hatchmark/elements": "workspace:*" } });
const preview = pkg("@hatchmark/preview", { private: true });
const workspace = [engine, elements, react, preview];

describe("publishOrder", () => {
  it("publishes a dependency before the packages that depend on it, whatever the listed order", () => {
    expect(
      publishOrder(["@hatchmark/react", "hatchmark", "@hatchmark/elements"], workspace).map(
        (p) => p.name,
      ),
    ).toEqual(["@hatchmark/elements", "@hatchmark/react", "hatchmark"]);
  });

  it("publishes only the listed packages", () => {
    expect(publishOrder(["hatchmark", "@hatchmark/elements"], workspace)).toEqual([
      engine,
      elements,
    ]);
  });

  it("refuses a package whose workspace dependency is not listed", () => {
    expect(() => publishOrder(["@hatchmark/react"], workspace)).toThrow(
      /must be published with it/,
    );
  });

  it("refuses private, unknown and missing packages", () => {
    expect(() => publishOrder(["@hatchmark/preview"], workspace)).toThrow(/private/);
    expect(() => publishOrder(["@hatchmark/vue"], workspace)).toThrow(/not a package/);
    expect(() => publishOrder([], workspace)).toThrow(/no package/);
  });
});

describe("releaseVersion", () => {
  it("takes the version from the release tag", () => {
    expect(releaseVersion([engine, elements], "v0.1.0")).toBe("0.1.0");
  });

  it("takes the shared package version in a dry run without a tag", () => {
    expect(releaseVersion([engine, elements], "")).toBe("0.1.0");
  });

  it("refuses a package at another version than the tag or its siblings", () => {
    expect(() => releaseVersion([engine], "v0.2.0")).toThrow(/is at 0.1.0/);
    expect(() =>
      releaseVersion([engine, pkg("@hatchmark/elements", { version: "0.0.0" })], ""),
    ).toThrow(/one version/);
    expect(() => releaseVersion([engine], "0.1.0")).toThrow(/must be v0.1.0/);
  });
});

describe("distTag", () => {
  const stable = (tag_name: string) => ({ tag_name, draft: false, prerelease: false });

  it("puts the highest stable release on latest", () => {
    expect(distTag("0.1.0", false, [stable("v0.1.0")])).toBe("latest");
    expect(distTag("0.2.1", false, [stable("v0.1.0"), stable("v0.2.0"), stable("v0.2.1")])).toBe(
      "latest",
    );
  });

  it("puts a patch to an older line on that line's tag, leaving latest alone", () => {
    expect(distTag("0.1.1", false, [stable("v0.1.0"), stable("v0.2.0"), stable("v0.1.1")])).toBe(
      "latest-0.1",
    );
  });

  it("leaves latest alone when npm's latest is already a higher version", () => {
    expect(distTag("0.1.0", false, [stable("v0.1.0")], "0.2.0")).toBe("latest-0.1");
    expect(distTag("0.1.0", false, [stable("v0.1.0")], "0.1.0")).toBe("latest");
    expect(distTag("0.1.0", false, [stable("v0.1.0")], "0.0.0")).toBe("latest");
    expect(distTag("0.1.0", false, [stable("v0.1.0")], "0.2.0-rc.1")).toBe("latest-0.1");
    expect(distTag("0.1.0", false, [stable("v0.1.0")], "0.1.0-rc.1")).toBe("latest");
  });

  it("puts prereleases on next", () => {
    expect(distTag("0.2.0-rc.1", false, [stable("v0.1.0")])).toBe("next");
    expect(distTag("0.1.1", true, [stable("v0.1.0")])).toBe("next");
  });
});
