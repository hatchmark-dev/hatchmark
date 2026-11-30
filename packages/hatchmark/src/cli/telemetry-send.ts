import { VERSION } from "../version.js";

const [url, body] = process.argv.slice(2);
if (url !== undefined && body !== undefined) {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": `hatchmark/${VERSION}` },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
  } catch {}
}
