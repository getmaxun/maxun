/**
 * Adds the result of one scrapeSchema action to the rows captured under the same name and
 * returns those rows. Fields the last row does not have yet are joined to it; a field that
 * repeats starts a new row.
 */
export function addTextCapture(
  groups: Record<string, Record<string, any>[]>,
  name: string,
  result: Record<string, any>
): Record<string, any>[] {
  if (!Array.isArray(groups[name])) groups[name] = [];
  const rows = groups[name];

  const fields = Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
  const lastRow = rows[rows.length - 1];

  if (!lastRow || Object.keys(fields).some((key) => lastRow.hasOwnProperty(key))) {
    rows.push(fields);
  } else {
    Object.assign(lastRow, fields);
  }

  return rows;
}
