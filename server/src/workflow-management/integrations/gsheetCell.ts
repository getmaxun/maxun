// Google Sheets rejects a cell with more than 50,000 characters
// (https://support.google.com/docs/answer/37603).
const GOOGLE_SHEETS_MAX_CELL_CHARS = 50_000;
const TRUNCATION_MARK = "\n[truncated]";

export function limitSheetCell(value: unknown): unknown {
  const cell =
    typeof value === "object" && value !== null ? JSON.stringify(value) : value;
  if (typeof cell !== "string" || cell.length <= GOOGLE_SHEETS_MAX_CELL_CHARS) {
    return cell;
  }
  return cell.slice(0, GOOGLE_SHEETS_MAX_CELL_CHARS - TRUNCATION_MARK.length) + TRUNCATION_MARK;
}
