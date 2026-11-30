import { describe, expect, it } from "vitest";
import { type PublishedRelease, releaseImageTags } from "./release-image-tags.ts";

const stable = (version: string) => ({ tag: `v${version}`, prerelease: false });
const published = (tag_name: string, prerelease = false, draft = false): PublishedRelease => ({
  tag_name,
  draft,
  prerelease,
});

describe("releaseImageTags", () => {
  it("tags the first stable release with its version, major.minor and latest", () => {
    expect(releaseImageTags(stable("1.4.2"), "1.4.2", [published("v1.4.2")])).toEqual([
      "1.4.2",
      "1.4",
      "latest",
    ]);
  });

  it("gives a prerelease only its exact version", () => {
    expect(
      releaseImageTags(stable("1.5.0-rc.1"), "1.5.0-rc.1", [published("v1.5.0-rc.1")]),
    ).toEqual(["1.5.0-rc.1"]);
    expect(
      releaseImageTags({ tag: "v1.4.3", prerelease: true }, "1.4.3", [published("v1.4.3", true)]),
    ).toEqual(["1.4.3"]);
  });

  it("moves no alias when the release is no longer published as stable", () => {
    expect(releaseImageTags(stable("1.4.3"), "1.4.3", [published("v1.4.2")])).toEqual(["1.4.3"]);
    expect(
      releaseImageTags(stable("1.4.3"), "1.4.3", [published("v1.4.2"), published("v1.4.3", true)]),
    ).toEqual(["1.4.3"]);
    expect(
      releaseImageTags(stable("1.4.3"), "1.4.3", [
        published("v1.4.2"),
        published("v1.4.3", false, true),
      ]),
    ).toEqual(["1.4.3"]);
  });

  it("keeps latest on the stable release when a prerelease follows it", () => {
    const releases = [published("v1.4.2"), published("v2.0.0", true), published("v1.4.3")];
    expect(releaseImageTags({ tag: "v2.0.0", prerelease: true }, "2.0.0", releases)).toEqual([
      "2.0.0",
    ]);
    expect(releaseImageTags(stable("1.4.3"), "1.4.3", releases)).toEqual([
      "1.4.3",
      "1.4",
      "latest",
    ]);
  });

  it("ignores tags without a published release, drafts and non-semver tags", () => {
    const releases = [
      published("v1.4.2"),
      published("v1.4.3"),
      published("v3.0.0", false, true),
      published("vbogus"),
    ];
    expect(releaseImageTags(stable("1.4.3"), "1.4.3", releases)).toEqual([
      "1.4.3",
      "1.4",
      "latest",
    ]);
  });

  it("never moves major.minor or latest back to an older stable release", () => {
    const releases = [
      published("v2.0.0"),
      published("v1.4.5"),
      published("v1.4.3"),
      published("v1.4.2"),
      published("v1.3.9"),
      published("v2.0.1"),
      published("v1.10.0"),
    ];
    expect(releaseImageTags(stable("1.4.3"), "1.4.3", releases)).toEqual(["1.4.3"]);
    expect(releaseImageTags(stable("1.4.2"), "1.4.2", releases)).toEqual(["1.4.2"]);
    expect(releaseImageTags(stable("1.3.9"), "1.3.9", releases)).toEqual(["1.3.9", "1.3"]);
    expect(releaseImageTags(stable("1.10.0"), "1.10.0", releases)).toEqual(["1.10.0", "1.10"]);
    expect(releaseImageTags(stable("2.0.1"), "2.0.1", releases)).toEqual([
      "2.0.1",
      "2.0",
      "latest",
    ]);
  });

  it("refuses a tag that doesn't match the package version", () => {
    expect(() => releaseImageTags(stable("1.4.3"), "1.4.2", [])).toThrow(/must be v1\.4\.2/);
    expect(() => releaseImageTags({ tag: "1.4.2", prerelease: false }, "1.4.2", [])).toThrow(
      /must be v1\.4\.2/,
    );
  });

  it("refuses versions that aren't Docker-safe semantic versions", () => {
    for (const version of [
      "bogus",
      "1.4",
      "01.4.2",
      "1.4.2+build.1",
      "1.4.2-",
      "1.4.2-rc..1",
      `1.0.0-${"a".repeat(130)}`,
    ]) {
      expect(() => releaseImageTags(stable(version), version, [])).toThrow(
        /not a semantic version/,
      );
    }
  });
});
