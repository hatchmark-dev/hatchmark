import { SaxesParser } from "saxes";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Why an SVG file cannot be drawn as a logo: "is not well-formed XML" or "does not have an <svg>
 * root element in the SVG namespace"; undefined otherwise. Parses the markup only; nothing in it is
 * fetched or run.
 */
export function svgProblem(source: string): string | undefined {
  const parser = new SaxesParser({ xmlns: true });
  let root: { uri: string; local: string } | undefined;
  parser.on("opentag", (tag) => {
    root ??= { uri: tag.uri, local: tag.local };
  });
  try {
    parser.write(source.replace(/^\uFEFF/, "")).close();
  } catch {
    return "is not well-formed XML";
  }
  return root?.uri === SVG_NAMESPACE && root.local === "svg"
    ? undefined
    : "does not have an <svg> root element in the SVG namespace";
}
