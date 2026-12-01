import { useState } from "react";
import {
  type BlockPayload,
  HatchmarkChart,
  HatchmarkProvider,
  type Picks,
} from "../../src/index.js";

export function App({
  endpoint,
  revenue,
  countries,
  initial = {},
}: {
  endpoint: string;
  revenue: BlockPayload;
  countries?: BlockPayload;
  initial?: Picks;
}) {
  const [picks, setPicks] = useState<Picks>(initial);
  return (
    <HatchmarkProvider
      endpoint={endpoint}
      theme="light"
      picks={picks}
      onPick={(d) => setPicks(d.picks)}
    >
      <output id="picks">{JSON.stringify(picks)}</output>
      <HatchmarkChart block="sales.revenue" payload={revenue} />
      <HatchmarkChart
        block="sales.countries"
        payload={countries}
        style={{ display: "block", width: 640 }}
      />
    </HatchmarkProvider>
  );
}
