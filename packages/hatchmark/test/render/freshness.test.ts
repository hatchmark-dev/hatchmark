import { describe, expect, it } from "vitest";
import { freshnessMessage } from "../../runtime/freshness.js";

const at = (iso: string) => Date.parse(iso);

describe("the freshness banner", () => {
  const ok = {
    updated_at: "2026-11-30T06:00:00.000Z",
    stale_at: "2026-11-30T08:15:00.000Z",
    last_run: { at: "2026-11-30T06:00:00.000Z", ok: true },
    build: "a1b2c3d4e5f6",
  };
  const failed = { ...ok, last_run: { at: "2026-11-30T07:00:00.000Z", ok: false } };

  it("stays hidden until the late time, even after a failed run", () => {
    expect(freshnessMessage(ok, at("2026-11-30T08:00:00Z"), "en-US", ok.build)).toBeUndefined();
    expect(freshnessMessage(failed, at("2026-11-30T07:05:00Z"), "en-US", ok.build)).toBeUndefined();
    expect(
      freshnessMessage({ ...ok, stale_at: null }, at("2027-01-01T00:00:00Z"), "en-US"),
    ).toBeUndefined();
  });

  it("says when the data is late", () => {
    const late = freshnessMessage(ok, at("2026-11-30T08:16:00Z"), "en-US", ok.build);
    expect(late?.lead).toBe("Data may be out of date.");
    expect(late?.message).toMatch(
      /^It was last updated .*, and a newer update was expected by .*\.$/,
    );
  });

  it("names the failed refresh once late", () => {
    expect(
      freshnessMessage(failed, at("2026-11-30T08:16:00Z"), "en-US", ok.build)?.message,
    ).toMatch(/^The refresh at .* failed, so this page still shows data updated .*\.$/);
    expect(
      freshnessMessage(
        { updated_at: null, stale_at: "2026-11-30T08:15:00.000Z", last_run: failed.last_run },
        at("2026-11-30T09:00:00Z"),
        "en-US",
      )?.message,
    ).toMatch(/^The refresh at .* failed\.$/);
  });

  it("ignores a failure older than the data the page shows", () => {
    const old = { ...ok, last_run: { at: "2026-11-30T05:00:00.000Z", ok: false } };
    expect(freshnessMessage(old, at("2026-11-30T08:16:00Z"), "en-US", ok.build)?.message).toMatch(
      /^It was last updated/,
    );
  });

  it("asks for a reload when a newer build replaced the page, instead of claiming its data", () => {
    const newer = freshnessMessage(ok, at("2026-11-30T07:00:00Z"), "en-US", "000000000000");
    expect(newer).toMatchObject({ lead: "Newer data is available.", reload: true });
    expect(newer?.message).toMatch(/^This page shows an earlier build than the one updated .*\.$/);
    expect(
      freshnessMessage({ ...ok, build: null }, at("2026-11-30T07:00:00Z"), "en-US", "000000000000"),
    ).toBeUndefined();
  });
});
