import { useState } from "react";
import {
  type BlockPayload,
  HatchmarkChart,
  HatchmarkProvider,
  type Picks,
} from "../../src/index.js";

export function App({ endpoint, revenue }: { endpoint: string; revenue: BlockPayload }) {
  const [picks, setPicks] = useState<Picks>({});
  return (
    <HatchmarkProvider
      endpoint={endpoint}
      theme="light"
      picks={picks}
      onPick={(d) => setPicks(d.picks)}
    >
      <output id="picks">{JSON.stringify(picks)}</output>
      <HatchmarkChart block="sales.revenue" payload={revenue} />
      <HatchmarkChart block="sales.countries" style={{ display: "block", width: 640 }} />
    </HatchmarkProvider>
  );
}
