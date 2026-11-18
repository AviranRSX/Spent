// Characters Windows and macOS reject in file names. The browser suggests the
// document title as the PDF file name.
const FILE_NAME_UNSAFE = /[\\/:*?"<>|]+/g;

const FIRST_STRONG_ISOLATE = "⁨";
const POP_DIRECTIONAL_ISOLATE = "⁩";

/**
 * Joins subtitle parts with " · ", wrapping each in a first-strong isolate so
 * a Hebrew word next to digits cannot pull them into its right-to-left run
 * (which would print "3–9 May" as "9–3").
 */
export function joinReportParts(parts: ReadonlyArray<string | null | undefined>): string {
  return parts
    .map((part) => (part ?? "").trim())
    .filter((part) => part !== "")
    .map((part) => FIRST_STRONG_ISOLATE + part + POP_DIRECTIONAL_ISOLATE)
    .join(" · ");
}

export function buildReportDocumentTitle(
  parts: ReadonlyArray<string | null | undefined>
): string {
  return parts
    .map((part) => (part ?? "").replace(FILE_NAME_UNSAFE, " ").replace(/\s+/g, " ").trim())
    .filter((part) => part !== "")
    .join(" - ");
}
