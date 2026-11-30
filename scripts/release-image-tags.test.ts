import { describe, expect, it } from "vitest";
import { releaseImageTags } from "./release-image-tags.ts";

const stable = (version: string) => ({ tag: `v${version}`, prerelease: false });

describe("releaseImageTags", () => {
  it("tags the first stable release with its version, major.minor and latest", () => {
    expect(releaseImageTags(stable("1.4.2"), "1.4.2", [])).toEqual(["1.4.2", "1.4", "latest"]);
    expect(releaseImageTags(stable("0.1.0"), "0.1.0", ["v0.1.0"])).toEqual([
      "0.1.0",
      "0.1",
      "latest",
    ]);
  });

  it("gives a prerelease only its exact version", () => {
    expect(releaseImageTags(stable("1.5.0-rc.1"), "1.5.0-rc.1", [])).toEqual(["1.5.0-rc.1"]);
    expect(releaseImageTags({ tag: "v1.4.3", prerelease: true }, "1.4.3", [])).toEqual(["1.4.3"]);
  });

  it("never moves major.minor or latest back to an older release", () => {
    const published = ["v2.0.0", "v1.4.5", "v1.4.2", "v2.1.0-rc.1", "vbogus", "1.9.9"];
    expect(releaseImageTags(stable("1.4.3"), "1.4.3", published)).toEqual(["1.4.3"]);
    expect(releaseImageTags(stable("1.3.9"), "1.3.9", published)).toEqual(["1.3.9", "1.3"]);
    expect(releaseImageTags(stable("2.0.1"), "2.0.1", published)).toEqual([
      "2.0.1",
      "2.0",
      "latest",
    ]);
    expect(releaseImageTags(stable("1.10.0"), "1.10.0", ["v1.9.0"])).toEqual([
      "1.10.0",
      "1.10",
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
