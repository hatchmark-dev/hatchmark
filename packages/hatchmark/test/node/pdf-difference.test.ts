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

  it("diagnoses an object whose number is thousands of digits long", () => {
    const garbled = (content: string) =>
      Buffer.from(
        `%PDF-1.4\n${"9".repeat(32768)} 0 obj\n<</Length 1>>\nstream\n${content}\nendstream\nendobj\n%%EOF\n`,
      );
    const text = pdfDifference(garbled("a"), garbled("b"));
    expect(text).toContain("sizes 32830 and 32830 bytes; first difference at byte 32805");
    expect(text).toContain(`in object ${"9".repeat(40)}: <</Length 1>>`);
    expect(text).toContain("decoded stream: 1 and 1 bytes; first difference at byte 0");
  });

  it("finds the object when its generation number differs", () => {
    const header = "%PDF-1.4\n2 0 obj\n<<>>\nendobj\n%%EOF\n";
    const text = pdfDifference(
      Buffer.from(header),
      Buffer.from(header.replace("2 0 obj", "2 1 obj")),
    );
    expect(text).toContain("in object 2 0: <<>>");
    expect(text).toContain("the second file has object 2 1 here");
  });

  it("says the dictionaries differ when only a stream's dictionary changed", () => {
    const content = deflateSync("BT ET");
    const withFoo = (foo: number) =>
      Buffer.concat([
        Buffer.from(
          `%PDF-1.4\n2 0 obj\n<</Length ${content.length} /Filter /FlateDecode /Foo ${foo}>>\nstream\n`,
        ),
        content,
        Buffer.from("\nendstream\nendobj\n%%EOF\n"),
      ]);
    const text = pdfDifference(withFoo(111), withFoo(222));
    expect(text).toContain("the dictionaries differ");
    expect(text).not.toContain("compressed bytes");
  });
});
