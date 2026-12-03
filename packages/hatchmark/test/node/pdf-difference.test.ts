import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { pdfDifference } from "../browser/pdf-difference.js";

function pdf(text: string, id = "aa"): Buffer {
  const content = deflateSync(text);
  return Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n"),
    Buffer.from(`2 0 obj\n<</Length ${content.length} /Filter /FlateDecode>> stream\n`),
    content,
    Buffer.from(
      `\nendstream\nendobj\ntrailer\n<</Size 3 /Root 1 0 R /ID [<${id}> <${id}>]>>\n%%EOF\n`,
    ),
  ]);
}

describe("pdfDifference", () => {
  it("is undefined for the same bytes", () => {
    expect(pdfDifference(pdf("BT (Sales) Tj ET"), pdf("BT (Sales) Tj ET"))).toBeUndefined();
  });

  it("names the object and shows the first difference in its decoded stream", () => {
    const text = pdfDifference(
      pdf("BT /F1 12 Tf (Sales) Tj ET"),
      pdf("BT /F1 12 Tf (Sales!) Tj ET"),
    );
    expect(text).toContain("in object 2 0: <</Length");
    expect(text).toContain("/Filter /FlateDecode>>");
    expect(text).toContain("decoded stream: 26 and 27 bytes; first difference at byte 19");
    expect(text).toContain('"BT /F1 12 Tf (Sales) Tj ET"');
    expect(text).toContain('"BT /F1 12 Tf (Sales!) Tj ET"');
  });

  it("places a difference after the last object in the trailer", () => {
    const text = pdfDifference(pdf("BT ET", "aa"), pdf("BT ET", "bb"));
    expect(text).toContain("outside every object: the header, cross-reference table or trailer");
    expect(text).toContain("/ID [<aa> <aa>]");
    expect(text).toContain("/ID [<bb> <bb>]");
  });
});
