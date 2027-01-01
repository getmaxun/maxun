/**
 * Lists every Google Sheet the user can reach, including those in shared drives.
 * Drive returns results in pages, so follow nextPageToken until the end.
 */
export async function listSpreadsheets(drive: any): Promise<any[]> {
  const files: any[] = [];
  let pageToken: string | undefined;

  do {
    const { data } = await drive.files.list({
      q: "mimeType='application/vnd.google-apps.spreadsheet'",
      fields: "nextPageToken, files(id, name)",
      pageSize: 1000,
      pageToken,
      corpora: "allDrives",
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    files.push(...(data.files || []));
    pageToken = data.nextPageToken || undefined;
  } while (pageToken);

  return files;
}
