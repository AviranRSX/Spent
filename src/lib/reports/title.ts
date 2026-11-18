// Characters Windows and macOS reject in file names. The browser suggests the
// document title as the PDF file name.
const FILE_NAME_UNSAFE = /[\/:*?"<>|]+/g;

export function buildReportDocumentTitle(
  parts: ReadonlyArray<string | null | undefined>
): string {
  return parts
    .map((part) => (part ?? "").replace(FILE_NAME_UNSAFE, " ").replace(/\s+/g, " ").trim())
    .filter((part) => part !== "")
    .join(" - ");
}
