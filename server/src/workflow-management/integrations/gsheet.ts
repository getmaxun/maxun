import { google } from "googleapis";
import logger from "../../logger";
import Run from "../../models/Run";
import Robot from "../../models/Robot";
import { toSheetRows } from "../../utils/sheetRows";

interface GoogleSheetUpdateTask {
  robotId: string;
  runId: string;
  status: 'pending' | 'completed' | 'failed';
  retries: number;
}

interface SerializableOutput {
  scrapeSchema?: Record<string, any[]>;
  scrapeList?: Record<string, any[]>;
  markdown?: Array<{ content: string }>;
  html?: Array<{ content: string }>;
  crawl?: Record<string, any[]>;
  search?: any;
}


const MAX_RETRIES = 5;
const MAX_QUEUE_SIZE = 1000;

export let googleSheetUpdateTasks: { [runId: string]: GoogleSheetUpdateTask } = {};
let isProcessingGoogleSheets = false;

export function addGoogleSheetUpdateTask(runId: string, task: GoogleSheetUpdateTask): boolean {
  const currentSize = Object.keys(googleSheetUpdateTasks).length;

  if (currentSize >= MAX_QUEUE_SIZE) {
    logger.log('warn', `Google Sheets task queue full (${currentSize}/${MAX_QUEUE_SIZE}), dropping oldest task`);
    const oldestKey = Object.keys(googleSheetUpdateTasks)[0];
    if (oldestKey) {
      delete googleSheetUpdateTasks[oldestKey];
    }
  }

  googleSheetUpdateTasks[runId] = task;
  return true;
}

export async function updateGoogleSheet(robotId: string, runId: string) {
  try {
    const run = await Run.findOne({ where: { runId } });

    if (!run) {
      throw new Error(`Run not found for runId: ${runId}`);
    }

    const plainRun = run.toJSON();

    if (plainRun.status === 'success') {
      const robot = await Robot.findOne({ where: { 'recording_meta.id': robotId } });

      if (!robot) {
        throw new Error(`Robot not found for robotId: ${robotId}`);
      }

      const plainRobot = robot.toJSON();
      const spreadsheetId = plainRobot.google_sheet_id;
      
      if (!plainRobot.google_sheet_email || !spreadsheetId) {
        console.log('Google Sheets integration not configured.');
        return;
      }

      console.log(`Preparing to write data to Google Sheet for robot: ${robotId}, spreadsheetId: ${spreadsheetId}`);
      
      const serializableOutput = plainRun.serializableOutput as SerializableOutput;
      
      if (serializableOutput) {
        if (serializableOutput.scrapeSchema && typeof serializableOutput.scrapeSchema === "object") {
          for (const [groupName, schemaArray] of Object.entries(serializableOutput.scrapeSchema)) {
            if (!Array.isArray(schemaArray) || schemaArray.length === 0) continue;

            await processOutputType(
              robotId,
              spreadsheetId,
              `Schema - ${groupName}`,
              schemaArray,
              plainRobot
            );
          }
        }

        if (serializableOutput.scrapeList && typeof serializableOutput.scrapeList === "object") {
          for (const [listName, listArray] of Object.entries(serializableOutput.scrapeList)) {
            if (!Array.isArray(listArray) || listArray.length === 0) continue;

            await processOutputType(
              robotId,
              spreadsheetId,
              `List - ${listName}`,
              listArray,
              plainRobot
            );
          }
        }

        if (serializableOutput.markdown && Array.isArray(serializableOutput.markdown) && serializableOutput.markdown.length > 0) {
          const markdownData = serializableOutput.markdown.map((item, index) => ({
            "Index": index + 1,
            "Content": item.content || ""
          }));

          await processOutputType(
            robotId,
            spreadsheetId,
            'Markdown',
            markdownData,
            plainRobot
          );
        }

        if (serializableOutput.html && Array.isArray(serializableOutput.html) && serializableOutput.html.length > 0) {
          const htmlData = serializableOutput.html.map((item, index) => ({
            "Index": index + 1,
            "Content": item.content || ""
          }));

          await processOutputType(
            robotId,
            spreadsheetId,
            'HTML',
            htmlData,
            plainRobot
          );
        }

        if (serializableOutput.crawl && typeof serializableOutput.crawl === "object") {
          for (const [crawlName, crawlArray] of Object.entries(serializableOutput.crawl)) {
            if (!Array.isArray(crawlArray) || crawlArray.length === 0) continue;

            await processOutputType(
              robotId,
              spreadsheetId,
              `Crawl - ${crawlName}`,
              crawlArray,
              plainRobot
            );
          }
        }

        if (serializableOutput.search) {
          let searchData: any[] = [];

          if (serializableOutput.search.results && Array.isArray(serializableOutput.search.results)) {
            searchData = serializableOutput.search.results;
          } else if (Array.isArray(serializableOutput.search)) {
            searchData = serializableOutput.search;
          } else {
            searchData = [serializableOutput.search];
          }

          if (searchData.length > 0) {
            await processOutputType(
              robotId,
              spreadsheetId,
              'Search Results',
              searchData,
              plainRobot
            );
          }
        }

      }
      
      if (plainRun.binaryOutput && Object.keys(plainRun.binaryOutput).length > 0) {
        const screenshots = Object.entries(plainRun.binaryOutput).map(([key, url]) => ({
          "Screenshot Key": key,
          "Screenshot URL": url
        }));
        
        await processOutputType(
          robotId,
          spreadsheetId,
          'Screenshot',
          screenshots,
          plainRobot
        );
      }
      
      console.log(`Data written to Google Sheet successfully for Robot: ${robotId} and Run: ${runId}`);
    } else {
      console.log('Run status is not success or serializableOutput is missing.');
    }
  } catch (error: any) {
    console.error(`Failed to write data to Google Sheet for Robot: ${robotId} and Run: ${runId}: ${error.message}`);
    throw error;
  }
}

async function processOutputType(
  robotId: string, 
  spreadsheetId: string, 
  outputType: string, 
  outputData: any[], 
  robotConfig: any
) {
  const data = outputData;
  const sheetName = outputType;

  if (!Array.isArray(data) || data.length === 0) {
    console.log(`No data to write for ${sheetName}. Skipping.`);
    return;
  }

  await ensureSheetExists(spreadsheetId, sheetName, robotConfig);

  const formattedData = data.map(item => {
    const flatRow: Record<string, any> = {};
    for (const [key, value] of Object.entries(item || {})) {
      flatRow[key] =
        typeof value === "object" && value !== null ? JSON.stringify(value) : value;
    }
    return flatRow;
  });

  await writeDataToSheet(robotId, spreadsheetId, formattedData, sheetName, robotConfig);
  console.log(`Data written to ${sheetName} sheet for ${outputType} data`);
}

async function ensureSheetExists(spreadsheetId: string, sheetName: string, robotConfig: any) {
  try {
    const oauth2Client = getOAuth2Client(robotConfig);
    const sheets = google.sheets({ version: 'v4', auth: oauth2Client });
    
    const response = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties.title'
    });
    
    const existingSheets = response.data.sheets?.map((sheet: any) => sheet.properties?.title) || [];
    
    if (!existingSheets.includes(sheetName)) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              addSheet: {
                properties: {
                  title: sheetName
                }
              }
            }
          ]
        }
      });
      console.log(`Created new sheet: ${sheetName}`);
    }
  } catch (error: any) {
    logger.log('error', `Error ensuring sheet exists: ${error.message}`);
    throw error;
  }
}

function getOAuth2Client(robotConfig: any) {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );

  oauth2Client.setCredentials({
    access_token: robotConfig.google_access_token,
    refresh_token: robotConfig.google_refresh_token,
  });

  return oauth2Client;
}

export async function writeDataToSheet(
  robotId: string, 
  spreadsheetId: string, 
  data: any[], 
  sheetName: string = 'Sheet1',
  robotConfig?: any
) {
  try {
    let robot = robotConfig;
    
    if (!robot) {
      robot = await Robot.findOne({ where: { 'recording_meta.id': robotId } });

      if (!robot) {
        throw new Error(`Robot not found for robotId: ${robotId}`);
      }
      
      robot = robot.toJSON();
    }

    if (!robot.google_access_token || !robot.google_refresh_token) {
      throw new Error('Google Sheets access not configured for user');
    }

    const oauth2Client = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      process.env.GOOGLE_REDIRECT_URI
    );

    oauth2Client.setCredentials({
      access_token: robot.google_access_token,
      refresh_token: robot.google_refresh_token,
    });

    oauth2Client.once('tokens', async (tokens: any) => {
      if (tokens.refresh_token || tokens.access_token) {
        const robotModel = await Robot.findOne({ where: { 'recording_meta.id': robotId } });
        if (robotModel) {
          const updateData: any = {};
          if (tokens.refresh_token) updateData.google_refresh_token = tokens.refresh_token;
          if (tokens.access_token) updateData.google_access_token = tokens.access_token;
          await robotModel.update(updateData);
        }
      }
    });

    const sheets = google.sheets({ version: 'v4', auth: oauth2Client });

    const checkResponse = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!1:1`, 
    });

    if (!data || data.length === 0) {
      console.log('No data to write. Exiting early.');
      return;
    }

    const existingHeaders: string[] = 
      checkResponse.data.values && 
      checkResponse.data.values[0] ? 
      checkResponse.data.values[0].map(String) : 
      [];

    const newSheet = toSheetRows(data);
    const merged = toSheetRows(data, existingHeaders);
    const newHeaders = merged.headers.slice(existingHeaders.length);

    // With no field in common the header row belongs to other data, so it is left alone
    let useExistingHeaders = newSheet.headers.some((header) => existingHeaders.includes(header));

    if (useExistingHeaders && newHeaders.length > 0) {
      try {
        await sheets.spreadsheets.values.update({
          spreadsheetId,
          range: `${sheetName}!1:1`,
          valueInputOption: 'RAW',
          // Null cells are skipped, so the headers already there are not rewritten
          requestBody: { values: [[...existingHeaders.map(() => null), ...newHeaders]] },
        });
        console.log(`Added new headers to sheet ${sheetName}: ${newHeaders.join(', ')}`);
      } catch (error: any) {
        useExistingHeaders = false;
        logger.log('warn', `Could not add headers to sheet ${sheetName}: ${error.message}`);
      }
    }

    let resource;
    
    if (useExistingHeaders) {
      resource = { values: merged.rows };
      console.log(`Headers already exist in sheet ${sheetName}, only appending data rows.`);
    } else {
      resource = { values: [newSheet.headers, ...newSheet.rows] };
      console.log(`Including headers in the append operation for sheet ${sheetName}.`);
    }

    console.log(`Attempting to write to spreadsheet: ${spreadsheetId}, sheet: ${sheetName}`);

    const response = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: `${sheetName}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: resource,
    });

    if (response.status === 200) {
      console.log(`Data successfully appended to sheet: ${sheetName}`);
    } else {
      console.error('Google Sheets append failed:', response);
    }

    logger.log(`info`, `Data written to Google Sheet: ${spreadsheetId}, sheet: ${sheetName}`);
  } catch (error: any) {
    logger.log(`error`, `Error writing data to Google Sheet: ${error.message}`);
    throw error;
  }
}

export const processGoogleSheetUpdates = async () => {
  if (isProcessingGoogleSheets) {
    logger.log('info', 'Google Sheets processing already in progress, skipping');
    return;
  }

  isProcessingGoogleSheets = true;

  try {
    const maxProcessingTime = 60000;
    const startTime = Date.now();

    while (Date.now() - startTime < maxProcessingTime) {
    let hasPendingTasks = false;

    for (const runId in googleSheetUpdateTasks) {
      const task = googleSheetUpdateTasks[runId];
      console.log(`Processing task for runId: ${runId}, status: ${task.status}`);

      if (task.status === 'pending') {
        hasPendingTasks = true;
        try {
          await updateGoogleSheet(task.robotId, task.runId);
          console.log(`Successfully updated Google Sheet for runId: ${runId}`);
          delete googleSheetUpdateTasks[runId];
        } catch (error: any) {
          console.error(`Failed to update Google Sheets for run ${task.runId}:`, error);
          if (task.retries < MAX_RETRIES) {
            googleSheetUpdateTasks[runId].retries += 1;
            console.log(`Retrying task for runId: ${runId}, attempt: ${task.retries}`);
          } else {
            console.log(`Max retries reached for runId: ${runId}. Removing task.`);
            delete googleSheetUpdateTasks[runId];
          }
        }
      } else if (task.status === 'completed' || task.status === 'failed') {
        delete googleSheetUpdateTasks[runId];
      }
    }

    if (!hasPendingTasks) {
      console.log('No pending tasks. Exiting loop.');
      break;
    }

      console.log('Waiting for 5 seconds before checking again...');
      await new Promise(resolve => setTimeout(resolve, 5000));
    }

    console.log('Google Sheets processing completed or timed out');
  } finally {
    isProcessingGoogleSheets = false;
  }
};