import type * as View from "../../../render/src/interact/table-view.js";

let loading: Promise<typeof View> | undefined;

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
