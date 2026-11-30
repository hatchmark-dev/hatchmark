import { describe, expect, it } from "vitest";
import { DatabaseError, rerunDeadlockVictims } from "../../src/node/database.js";

const VICTIM =
  'database source "sales": Invalid Input Error: SQL Server error [1205, severity 13]: Transaction (Process ID 54) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.';

const failing = (failures: Error[]) => {
  const calls: number[] = [];
  const run = async () => {
    calls.push(calls.length + 1);
    const failure = failures[calls.length - 1];
    if (failure !== undefined) throw failure;
    return "rows";
  };
  return { calls, run };
};

const pauses: number[] = [];
const pause = async (attempt: number) => {
  pauses.push(attempt);
};

describe("SQL Server deadlock victims", () => {
  it("reruns a read that SQL Server chose as a deadlock victim", async () => {
    pauses.length = 0;
    const { calls, run } = failing([new DatabaseError("HM2015", VICTIM)]);
    await expect(rerunDeadlockVictims("sqlserver", run, pause)).resolves.toBe("rows");
    expect(calls).toEqual([1, 2]);
    expect(pauses).toEqual([1]);
  });

  it("stops after three attempts and reports the last deadlock", async () => {
    pauses.length = 0;
    const victim = () => new DatabaseError("HM2015", VICTIM);
    const { calls, run } = failing([victim(), victim(), victim(), victim()]);
    await expect(rerunDeadlockVictims("sqlserver", run, pause)).rejects.toThrow("[1205,");
    expect(calls).toEqual([1, 2, 3]);
    expect(pauses).toEqual([1, 2]);
  });

  it("does not rerun other SQL Server errors or other databases", async () => {
    const other = failing([
      new DatabaseError("HM2015", 'database source "sales": SQL Server error [12050, severity 16]'),
    ]);
    await expect(rerunDeadlockVictims("sqlserver", other.run, pause)).rejects.toThrow("12050");
    expect(other.calls).toEqual([1]);
    const postgres = failing([new DatabaseError("HM2015", VICTIM)]);
    await expect(rerunDeadlockVictims("postgres", postgres.run, pause)).rejects.toThrow("[1205,");
    expect(postgres.calls).toEqual([1]);
  });
});
