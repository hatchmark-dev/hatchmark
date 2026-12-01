import { fetchBlock } from "@hatchmark/react/server";
import { Charts } from "./charts";

export const dynamic = "force-dynamic";

export default async function Page() {
  const volume = await fetchBlock("global_payments.kpi_2");
  return (
    <main>
      <h1>Meridian Pay payments</h1>
      <p>Data as of {volume.context.asOf}</p>
      <Charts volume={volume} />
    </main>
  );
}
