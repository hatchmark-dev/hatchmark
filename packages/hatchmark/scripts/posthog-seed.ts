import { SEED_EVENT, seedEvents } from "../test/node/posthog-seed-data.ts";

const token = process.env.POSTHOG_CI_PROJECT_TOKEN ?? "";
const host = (process.env.POSTHOG_CI_INGEST_HOST ?? "https://us.i.posthog.com").replace(/\/+$/, "");
if (!token.startsWith("phc_")) {
  throw new Error("set POSTHOG_CI_PROJECT_TOKEN to the test project's phc_ project token");
}

const batch = seedEvents().map((e) => ({
  event: SEED_EVENT,
  distinct_id: e.distinct_id,
  timestamp: e.timestamp,
  uuid: e.uuid,
  properties: {
    ...(e.plan !== undefined ? { plan: e.plan } : {}),
    ...(e.revenue !== undefined ? { revenue: e.revenue } : {}),
    $process_person_profile: false,
  },
}));

const response = await fetch(`${host}/batch/`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ api_key: token, historical_migration: true, batch }),
});
console.log(
  `sent ${batch.length} ${SEED_EVENT} events: ${response.status} ${await response.text()}`,
);
if (!response.ok) process.exitCode = 1;
