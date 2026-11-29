export const CONTACT_ENDPOINT = "/api/contact";

export const TEAM_SIZES = ["1-10", "11-50", "51-200", "201-1000", "1000+"] as const;

const MAX_LENGTH = { name: 100, email: 254, company: 100, note: 2000 };
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

export interface Contact {
  name: string;
  email: string;
  company: string;
  teamSize: (typeof TEAM_SIZES)[number];
  note: string;
}

export type ContactField = "name" | "email" | "company" | "teamSize" | "note";

export type ContactErrors = Partial<Record<ContactField, string>>;

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parseContact(
  input: Record<string, unknown>,
): { ok: true; contact: Contact } | { ok: false; errors: ContactErrors } {
  const contact = {
    name: text(input.name),
    email: text(input.email),
    company: text(input.company),
    teamSize: text(input.teamSize),
    note: text(input.note),
  };
  const errors: ContactErrors = {};
  if (!contact.name) errors.name = "Enter your name.";
  else if (contact.name.length > MAX_LENGTH.name) errors.name = "Use 100 characters or fewer.";
  if (!EMAIL.test(contact.email) || contact.email.length > MAX_LENGTH.email) {
    errors.email = "Enter a work email, like you@company.com.";
  }
  if (!contact.company) errors.company = "Enter your company.";
  else if (contact.company.length > MAX_LENGTH.company)
    errors.company = "Use 100 characters or fewer.";
  if (!(TEAM_SIZES as readonly string[]).includes(contact.teamSize))
    errors.teamSize = "Choose a team size.";
  if (contact.note.length > MAX_LENGTH.note) errors.note = "Use 2,000 characters or fewer.";
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, contact: contact as Contact };
}
