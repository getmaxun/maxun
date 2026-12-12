import axios, { Method } from "axios";

export const TASKADE_API_URL = "https://www.taskade.com/api/v1";

// Limits from the Taskade API reference: at most 20 tasks per create request,
// at most 2,000 characters per task, and 40 requests per 60 seconds per IP address.
const TASKS_PER_REQUEST = 20;
const MAX_TASK_LENGTH = 2000;
const REQUEST_INTERVAL_MS = 1500;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RETRY_AFTER_SECONDS = 60;

export interface TaskadeItem {
  id: string;
  name: string;
}

export interface TaskadeApiOptions {
  baseUrl?: string;
  intervalMs?: number;
}

type Row = Record<string, unknown>;

/** An error from the Taskade API. Its message is safe to show to the user. */
export class TaskadeApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "TaskadeApiError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Every Taskade request from this server takes the next free slot, across runs and routes,
// so that the server stays inside the API limit for its IP address.
let nextRequestAt = 0;

async function waitForTurn(intervalMs: number) {
  const now = Date.now();
  const start = Math.max(now, nextRequestAt);
  nextRequestAt = start + intervalMs;
  if (start > now) await sleep(start - now);
}

async function taskadeRequest<T>(
  token: string,
  method: Method,
  path: string,
  body: unknown,
  options: TaskadeApiOptions,
  attempt = 0
): Promise<T> {
  const baseUrl = options.baseUrl ?? TASKADE_API_URL;
  await waitForTurn(options.intervalMs ?? REQUEST_INTERVAL_MS);
  try {
    const response = await axios.request<T>({
      method,
      url: `${baseUrl}${path}`,
      data: body,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      timeout: 30000,
    });
    return response.data;
  } catch (error: any) {
    const status = error.response?.status;
    if (status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
      const header = error.response?.headers?.["retry-after"];
      const retryAfter = header === undefined || header === "" ? NaN : Number(header);
      const waitSeconds =
        Number.isFinite(retryAfter) && retryAfter >= 0
          ? Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS)
          : MAX_RETRY_AFTER_SECONDS;
      await sleep(waitSeconds * 1000);
      return taskadeRequest<T>(token, method, path, body, options, attempt + 1);
    }
    if (!status) {
      // No API response, for example a network failure. The route logs it and shows a generic message.
      throw new Error(`Taskade request failed: ${error.message}`);
    }
    throw new TaskadeApiError(`Taskade API error (${status}): ${error.response?.data?.message || error.message}`, status);
  }
}

/** Lists the workspaces that the token can access. Also checks that the token works. */
export async function listTaskadeWorkspaces(
  token: string,
  options: TaskadeApiOptions = {}
): Promise<TaskadeItem[]> {
  const data = await taskadeRequest<{ items?: Array<TaskadeItem | null> }>(
    token, "GET", "/workspaces", undefined, options
  );
  return (data.items || [])
    .filter((item): item is TaskadeItem => !!item && !!item.id)
    .map((item) => ({ id: item.id, name: item.name || item.id }));
}

/**
 * Lists the folders of every workspace, as "Workspace / Folder". The folder list of a workspace
 * includes its home folder, whose ID is the workspace ID.
 */
export async function listTaskadeFolders(
  token: string,
  options: TaskadeApiOptions = {}
): Promise<TaskadeItem[]> {
  const folders: TaskadeItem[] = [];
  for (const workspace of await listTaskadeWorkspaces(token, options)) {
    const data = await taskadeRequest<{ items?: Array<TaskadeItem | null> }>(
      token, "GET", `/workspaces/${encodeURIComponent(workspace.id)}/folders`, undefined, options
    );
    const items = (data.items || []).filter((item): item is TaskadeItem => !!item && !!item.id);
    if (items.length === 0) {
      folders.push(workspace);
      continue;
    }
    for (const folder of items) {
      folders.push({ id: folder.id, name: `${workspace.name} / ${folder.name || folder.id}` });
    }
  }
  return folders;
}

/** Lists the projects in a workspace folder. */
export async function listTaskadeProjects(
  token: string,
  folderId: string,
  options: TaskadeApiOptions = {}
): Promise<TaskadeItem[]> {
  const data = await taskadeRequest<{ items?: Array<{ id: string; name?: string } | null> }>(
    token, "GET", `/folders/${encodeURIComponent(folderId)}/projects`, undefined, options
  );
  return (data.items || [])
    .filter((item): item is { id: string; name?: string } => !!item && !!item.id)
    .map((item) => ({ id: item.id, name: item.name || "Untitled project" }));
}

function isObject(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isFilled(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

function withoutEmptyFields(row: Row): Row | null {
  const filled = Object.fromEntries(Object.entries(row).filter(([, value]) => isFilled(value)));
  return Object.keys(filled).length > 0 ? filled : null;
}

function toRow(item: unknown): Row | null {
  if (isObject(item)) return Object.values(item).some(isFilled) ? item : null;
  if (["string", "number", "boolean"].includes(typeof item) && String(item).trim() !== "") {
    return { Value: item };
  }
  return null;
}

/** Captured lists and texts: rows grouped by action name, or stored as an array of groups. */
function collectRows(output: unknown, rows: Row[]) {
  if (!output || typeof output !== "object") return;
  const groups = Array.isArray(output) ? output : Object.values(output);
  for (const group of groups) {
    for (const item of Array.isArray(group) ? group : [group]) {
      const row = toRow(item);
      if (row) rows.push(row);
    }
  }
}

/**
 * Crawl output is stored as `{ "Crawl Results": [page, ...] }` and search output as
 * `{ "Search Results": { results: [result, ...] } }`. Arrays and a top-level `results` also work.
 */
function collectPages(output: unknown): unknown[] {
  if (!output || typeof output !== "object") return [];
  if (Array.isArray(output)) return output;
  if (Array.isArray((output as Row).results)) return (output as Row).results as unknown[];
  return Object.values(output).flatMap((group) =>
    Array.isArray(group) ? group : isObject(group) && Array.isArray(group.results) ? group.results : []
  );
}

/**
 * A crawled page or search result also carries its HTML, Markdown, text, links and screenshots.
 * Only its title, URL, description and summary go into the task.
 */
function toPageRow(page: unknown): Row | null {
  if (!isObject(page) || page.error) return null;
  const metadata = isObject(page.metadata) ? page.metadata : {};
  const searchResult = isObject(page.searchResult) ? page.searchResult : {};
  return withoutEmptyFields({
    Title: page.title ?? searchResult.searchTitle ?? metadata.title,
    URL: page.url ?? metadata.url,
    Description: page.description ?? searchResult.searchDescription ?? metadata.description,
    Summary: page.summary,
  });
}

/**
 * Returns one row for each item that the robot captured: list items, captured text,
 * crawled pages and search results. Markdown, HTML and screenshots are not rows.
 */
export function getRowsFromRunOutput(serializableOutput: Record<string, any> | null | undefined): Row[] {
  const rows: Row[] = [];
  if (!serializableOutput) return rows;

  collectRows(serializableOutput.scrapeList, rows);
  collectRows(serializableOutput.scrapeSchema, rows);

  for (const page of [...collectPages(serializableOutput.crawl), ...collectPages(serializableOutput.search)]) {
    const row = toPageRow(page);
    if (row) rows.push(row);
  }

  return rows;
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(formatValue).filter(Boolean).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value).replace(/\s+/g, " ").trim();
}

function truncate(text: string, maxLength = MAX_TASK_LENGTH): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

/**
 * Turns one row into the text of one task. The first value leads, and the other
 * fields follow as "Field: value", for example "Blue mug | Price: $12 | URL: https://...".
 */
export function formatTaskContent(row: Row): string {
  const entries = Object.entries(row)
    .map(([key, value]) => [key.trim(), formatValue(value)] as const)
    .filter(([, value]) => value !== "");
  if (entries.length === 0) return "";

  const [[, lead], ...rest] = entries;
  const parts = [lead, ...rest.map(([key, value]) => (key ? `${key}: ${value}` : value))];
  return truncate(parts.join(" | "));
}

interface CreatedTask {
  id: string;
}

/**
 * Adds one parent task for the run at the end of the project, and one subtask for each row.
 * Returns the number of row tasks that were created.
 */
export async function createTaskadeTasks(
  token: string,
  projectId: string,
  title: string,
  rows: Row[],
  options: TaskadeApiOptions = {}
): Promise<number> {
  const contents = rows.map(formatTaskContent).filter((content) => content !== "");
  if (contents.length === 0) return 0;

  const path = `/projects/${encodeURIComponent(projectId)}/tasks/`;

  const parent = await taskadeRequest<{ item: CreatedTask[] }>(token, "POST", path, {
    tasks: [{ content: truncate(title), contentType: "text/plain", placement: "beforeend" }],
  }, options);
  const parentId = parent.item?.[0]?.id;
  if (!parentId) {
    throw new TaskadeApiError("Taskade API error: the run task was not created");
  }

  let created = 0;
  for (let i = 0; i < contents.length; i += TASKS_PER_REQUEST) {
    const batch = contents.slice(i, i + TASKS_PER_REQUEST).map((content) => ({
      content,
      contentType: "text/plain",
      taskId: parentId,
      placement: "beforeend",
    }));
    const result = await taskadeRequest<{ item: CreatedTask[] }>(token, "POST", path, { tasks: batch }, options);
    created += result.item?.length ?? batch.length;
  }
  return created;
}
