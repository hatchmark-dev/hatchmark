const [url, version] = process.argv.slice(2);
let body = "";
for await (const chunk of process.stdin) body += chunk;
if (url !== undefined && version !== undefined && body !== "") {
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": `hatchmark/${version}` },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
  } catch {}
}
