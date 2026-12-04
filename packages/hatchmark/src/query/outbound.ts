import { CODES, type Diagnostic, isDiagnosticCode } from "../diagnostics/index.js";

/**
 * Codes whose messages the query and catalog paths build only from the caller's own input, metric,
 * segment and dashboard names, and columns open to queries, when they point at no project file.
 */
const VERBATIM = new Set([
  "HM0002",
  "HM2013",
  "HM2018",
  "HM2052",
  "HM3001",
  "HM3002",
  "HM3003",
  "HM3004",
  "HM3005",
  "HM3006",
  "HM3007",
  "HM4032",
]);

/**
 * The one filter every diagnostic of the query and catalog paths passes on its way to a caller.
 * Other codes can carry data values, magnitudes, expressions, or columns the project doesn't open,
 * so they keep only their code, title, severity and pointer; hatchmark build and check give the
 * full text.
 */
export function outboundDiagnostics(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return diagnostics.map((d) => {
    if (VERBATIM.has(d.code) && d.file === undefined) {
      const { range: _range, frame: _frame, fix: _fix, ...rest } = d;
      return rest;
    }
    return {
      code: d.code,
      severity: d.severity,
      message: isDiagnosticCode(d.code) ? CODES[d.code].title : "a problem the project reports",
      ...(d.pointer !== undefined ? { pointer: d.pointer } : {}),
      help: "run hatchmark build or hatchmark check to see the details",
      docs: d.docs,
    };
  });
}
