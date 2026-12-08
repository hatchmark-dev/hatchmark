import type * as View from "../../../render/src/interact/table-view.js";

let loading: Promise<typeof View> | undefined;

/** Loads a table's search and pages on first use and forwards to them once they arrive. */
export const tableView: typeof View.tableView = (...a) => {
  let real: View.TableView | undefined;
  loading ??= import("../../../render/src/interact/table-view.js");
  void loading.then((m) => {
    if (!a[3].aborted) real = m.tableView(...a);
  });
  return {
    sorted: (sort) => real?.sorted(sort),
    searching: () => real?.searching() ?? false,
  };
};
