/**
 * Turns scraped items into a header list and rows for a spreadsheet.
 * Items can have different fields (a field that was not found is left out), so
 * the headers cover every item and each value is placed under its own header.
 * Headers already in the sheet keep their place and new ones go after them.
 */
export function toSheetRows(
  items: Record<string, any>[],
  existingHeaders: string[] = []
): { headers: string[]; rows: any[][] } {
  const fields = [...new Set(items.flatMap((item) => Object.keys(item)))];
  const headers = [...existingHeaders, ...fields.filter((field) => !existingHeaders.includes(field))];
  const rows = items.map((item) =>
    headers.map((header) => (Object.hasOwn(item, header) ? item[header] ?? '' : ''))
  );
  return { headers, rows };
}
