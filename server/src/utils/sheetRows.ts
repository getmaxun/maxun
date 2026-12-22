/**
 * Turns scraped items into a header list and rows for a spreadsheet.
 * Items can have different fields (a field that was not found is left out), so
 * the headers cover every item and each value is placed under its own header.
 */
export function toSheetRows(items: Record<string, any>[]): { headers: string[]; rows: any[][] } {
  const headers = [...new Set(items.flatMap((item) => Object.keys(item)))];
  const rows = items.map((item) => headers.map((header) => item[header] ?? ''));
  return { headers, rows };
}
