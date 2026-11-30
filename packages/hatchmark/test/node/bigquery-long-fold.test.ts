import { DuckDBInstance } from "@duckdb/node-api";
import { expect, it } from "vitest";
import { googleInstant } from "../../src/node/database.js";

const wall = (instant: number, zone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(new Date(instant))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
};

const earliest = (local: string, zone: string) => {
  const naive = Date.parse(`${local.replace(" ", "T")}Z`);
  for (let minutes = -15 * 60; minutes <= 15 * 60; minutes += 15) {
    const instant = naive + minutes * 60_000;
    if (wall(instant, zone) === local)
      return new Date(instant).toISOString().replace("T", " ").replace(".000Z", "+00");
  }
  return undefined;
};

it.each([
  ["Pacific/Kwajalein", "1969-09-30 13:00:00"],
  ["Pacific/Kwajalein", "1969-09-30 23:59:59"],
  ["America/Los_Angeles", "2025-11-02 01:30:00"],
  ["America/Los_Angeles", "2025-11-02 00:59:59"],
  ["America/Los_Angeles", "2025-11-02 02:00:00"],
  ["Europe/London", "2025-10-26 01:15:00"],
  ["Australia/Lord_Howe", "2025-04-06 01:45:00"],
  ["America/St_Johns", "2025-11-02 01:10:00"],
  ["Pacific/Apia", "2011-12-29 23:00:00"],
])(
  "places a repeated or ordinary %s wall-clock time %s at its earliest instant",
  async (zone, local) => {
    const instance = await DuckDBInstance.create(":memory:");
    const con = await instance.connect();
    try {
      await con.run("SET TimeZone = 'UTC'");
      const read = await con.runAndReadAll(
        `SELECT CAST(${googleInstant("dt", zone)} AS VARCHAR) FROM (SELECT TIMESTAMP '${local}' AS dt)`,
      );
      expect(read.getRows()[0]?.[0]).toBe(earliest(local, zone));
    } finally {
      con.closeSync();
      instance.closeSync();
    }
  },
);
