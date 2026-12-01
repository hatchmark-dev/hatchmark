"use client";
import { type BlockPayload, HatchmarkChart, HatchmarkProvider } from "@hatchmark/react";

const API = process.env.NEXT_PUBLIC_HATCHMARK_URL ?? "http://localhost:4000/api/v1";
const grid = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
  gap: 16,
};

export function Charts({ volume }: { volume: BlockPayload }) {
  return (
    <HatchmarkProvider endpoint={API}>
      <div style={grid}>
        <HatchmarkChart block="global_payments.kpi_2" payload={volume} />
        <HatchmarkChart block="global_payments.kpi_3" />
      </div>
      <HatchmarkChart block="global_payments.daily_volume" />
      <div style={grid}>
        <HatchmarkChart block="global_payments.top_countries" />
        <HatchmarkChart block="global_payments.auth_by_region" />
      </div>
      <HatchmarkChart block="global_payments.volume_by_country" />
      <HatchmarkChart block="global_payments.by_region" />
    </HatchmarkProvider>
  );
}
