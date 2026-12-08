import { describe, expect, it } from "vitest";
import { singleStatement, sqlserverQuery } from "../../src/node/database.js";

describe("SQL Server query wrapping", () => {
  it("reads a leading ;WITH as one statement", () => {
    expect(singleStatement("sqlserver", ";WITH c AS (SELECT 1 AS a) SELECT a FROM c;")).toBe(
      "WITH c AS (SELECT 1 AS a) SELECT a FROM c",
    );
    expect(singleStatement("sqlserver", " ; ;SELECT 1")).toBe("SELECT 1");
    expect(singleStatement("sqlserver", ";SELECT 1; SELECT 2")).toBeUndefined();
    expect(singleStatement("postgres", ";SELECT 1")).toBeUndefined();
  });

  it("keeps CTEs in front and moves a trailing OPTION clause to the end", () => {
    expect(
      sqlserverQuery(
        "WITH r AS (SELECT 1 AS k UNION ALL SELECT k + 1 FROM r WHERE k < 400) SELECT k FROM r OPTION (MAXRECURSION 1000)",
        "SELECT *",
      ),
    ).toBe(
      "WITH r AS (SELECT 1 AS k UNION ALL SELECT k + 1 FROM r WHERE k < 400),\nhm_q AS (\nSELECT k FROM r\n)\nSELECT * FROM hm_q\nOPTION (MAXRECURSION 1000)",
    );
    expect(sqlserverQuery("SELECT a FROM t option(maxdop 1)", "SELECT a")).toBe(
      "SELECT a FROM (\nSELECT a FROM t\n) AS hm_q\noption(maxdop 1)",
    );
    expect(sqlserverQuery("SELECT f(a) FROM t WHERE g(1) = (2)", "SELECT *")).toBe(
      "SELECT * FROM (\nSELECT f(a) FROM t WHERE g(1) = (2)\n) AS hm_q",
    );
  });

  it("picks an alias that no name in the query uses", () => {
    expect(sqlserverQuery("WITH hm_q AS (SELECT 1 AS a) SELECT a FROM hm_q", "SELECT *")).toBe(
      "WITH hm_q AS (SELECT 1 AS a),\nhm_q1 AS (\nSELECT a FROM hm_q\n)\nSELECT * FROM hm_q1",
    );
    expect(
      sqlserverQuery("WITH [HM_Q] AS (SELECT 1 AS hm_q1) SELECT hm_q1 FROM [HM_Q]", "SELECT *"),
    ).toContain("hm_q2 AS (");
  });
});
