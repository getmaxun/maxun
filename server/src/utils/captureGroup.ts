/**
 * maxun-core reports all the captures of a run so far, grouped by action name. Returns the rows
 * of the action that has just run, or undefined when they are not listed under its name.
 */
export function findCaptureGroup(typeKey: string, groups: any, actionName: string): any[] | undefined {
  if (!groups || typeof groups !== 'object' || Array.isArray(groups)) return undefined;
  if (Array.isArray(groups[actionName])) return groups[actionName];

  // Text captures without a name are filed under "Texts".
  return typeKey === 'scrapeSchema' && Array.isArray(groups.Texts) ? groups.Texts : undefined;
}
