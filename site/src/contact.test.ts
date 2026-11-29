import { describe, expect, it } from "vitest";
import { parseContact } from "./contact.ts";

const VALID = {
  name: "Ada Lovelace",
  email: "ada@example.com",
  company: "Analytical Engines",
  teamSize: "11-50",
  note: "We want weekly revenue pages for the sales team.",
};

describe("parseContact", () => {
  it("trims every field and accepts an empty note", () => {
    expect(parseContact({ ...VALID, name: "  Ada  ", note: undefined })).toEqual({
      ok: true,
      contact: { ...VALID, name: "Ada", note: "" },
    });
  });

  it("reports every invalid field at once", () => {
    const result = parseContact({ name: " ", email: "ada@", company: "", teamSize: "12", note: 4 });
    expect(result).toEqual({
      ok: false,
      errors: {
        name: "Enter your name.",
        email: "Enter a work email, like you@company.com.",
        company: "Enter your company.",
        teamSize: "Choose a team size.",
      },
    });
  });

  it.each([
    "ada",
    "ada@example",
    "ada @example.com",
    "ada@example..com",
    "@example.com",
    `${"a".repeat(250)}@x.io`,
  ])("rejects the email %s", (email) => {
    expect(parseContact({ ...VALID, email }).ok).toBe(false);
  });

  it("rejects fields over their length limits", () => {
    const result = parseContact({
      ...VALID,
      name: "a".repeat(101),
      company: "c".repeat(101),
      note: "n".repeat(2001),
    });
    expect(result.ok ? {} : Object.keys(result.errors)).toEqual(["name", "company", "note"]);
  });

  it("accepts fields exactly at their length limits", () => {
    expect(
      parseContact({
        ...VALID,
        name: "a".repeat(100),
        company: "c".repeat(100),
        note: "n".repeat(2000),
      }).ok,
    ).toBe(true);
  });
});
