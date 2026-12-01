import type * as Server from "./server.js";

export { prepare as geographiesFor } from "./geo.js";

function serverOnly(name: string): never {
  throw new Error(
    `${name} draws a chart on the server; call it from server code, not in a browser`,
  );
}

export const chartShadowHtml: typeof Server.chartShadowHtml = () => serverOnly("chartShadowHtml");
export const renderChartHtml: typeof Server.renderChartHtml = () => serverOnly("renderChartHtml");
export const payloadShadowHtml: typeof Server.payloadShadowHtml = () =>
  serverOnly("payloadShadowHtml");
