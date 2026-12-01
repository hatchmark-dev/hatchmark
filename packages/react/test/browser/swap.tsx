import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { type BlockPayload, HatchmarkChart, HatchmarkProvider } from "../../src/index.js";

const props = JSON.parse(document.getElementById("props")?.textContent ?? "{}") as {
  endpoint: string;
  revenue: BlockPayload;
};
const root = createRoot(document.getElementById("root") as HTMLElement);
const show = (chart: { block: string; payload?: BlockPayload }) =>
  root.render(
    <StrictMode>
      <HatchmarkProvider endpoint={props.endpoint}>
        <HatchmarkChart {...chart} style={{ display: "block", width: 640 }} />
      </HatchmarkProvider>
    </StrictMode>,
  );
show({ block: "sales.revenue", payload: props.revenue });
Object.assign(globalThis, { swap: () => show({ block: "sales.countries" }) });
