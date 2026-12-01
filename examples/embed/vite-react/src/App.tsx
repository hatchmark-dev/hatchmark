import { HatchmarkChart, HatchmarkProvider, type Picks, useHatchmarkBlock } from "@hatchmark/react";
import { useState } from "react";

const API = "http://localhost:4000/api/v1";
const PERIODS = { last_7_days: "Last 7 days", last_30_days: "Last 30 days" };
const grid = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
  gap: 16,
};

function AsOf({ period }: { period: string }) {
  const { payload } = useHatchmarkBlock("global_payments.kpi_2", { period });
  return <p>{payload ? `Data as of ${payload.context.asOf}` : "Loading…"}</p>;
}

export function App() {
  const [period, setPeriod] = useState<keyof typeof PERIODS>("last_30_days");
  const [picks, setPicks] = useState<Picks>({});
  const picked = Object.entries(picks.global_payments ?? {});
  return (
    <HatchmarkProvider endpoint={API} picks={picks} onPick={(event) => setPicks(event.picks)}>
      <main style={{ maxWidth: 1100, margin: "0 auto", padding: 24, fontFamily: "system-ui" }}>
        <h1>Meridian Pay payments</h1>
        <AsOf period={period} />
        <select value={period} onChange={(e) => setPeriod(e.target.value as keyof typeof PERIODS)}>
          {Object.entries(PERIODS).map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
        {picked.length > 0 && (
          <button type="button" onClick={() => setPicks({})}>
            Clear {picked.map(([id, value]) => `${id}: ${value}`).join(", ")}
          </button>
        )}
        <div style={grid}>
          <HatchmarkChart block="global_payments.kpi_2" period={period} />
          <HatchmarkChart block="global_payments.kpi_3" period={period} />
        </div>
        <HatchmarkChart block="global_payments.daily_volume" period={period} />
        <div style={grid}>
          <HatchmarkChart block="global_payments.top_countries" period={period} />
          <HatchmarkChart block="global_payments.auth_by_region" period={period} />
        </div>
        <HatchmarkChart block="global_payments.volume_by_country" period={period} />
        <HatchmarkChart block="global_payments.by_region" period={period} />
      </main>
    </HatchmarkProvider>
  );
}
