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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function taskadeRequest<T>(
  token: string,
  method: Method,
  path: string,
  body: unknown,
  options: TaskadeApiOptions,
  attempt = 0
): Promise<T> {
  const baseUrl = options.baseUrl ?? TASKADE_API_URL;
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
    const message = error.response?.data?.message || error.message;
    throw new Error(status ? `Taskade API error (${status}): ${message}` : `Taskade API error: ${message}`);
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

/** Lists the projects in a workspace. */
export async function listTaskadeProjects(
  token: string,
  workspaceId: string,
  options: TaskadeApiOptions = {}
): Promise<TaskadeItem[]> {
  const data = await taskadeRequest<{ items?: Array<{ id: string; name?: string } | null> }>(
    token, "GET", `/folders/${encodeURIComponent(workspaceId)}/projects`, undefined, options
  );
  return (data.items || [])
    .filter((item): item is { id: string; name?: string } => !!item && !!item.id)
    .map((item) => ({ id: item.id, name: item.name || "Untitled project" }));
}

function hasContent(row: unknown): row is Row {
  return (
    !!row &&
    typeof row === "object" &&
    !Array.isArray(row) &&
    Object.values(row as Row).some((value) => value !== null && value !== undefined && value !== "")
  );
}

function collectRows(output: unknown, rows: Row[]) {
  if (!output || typeof output !== "object") return;
  const groups = Array.isArray(output) ? output : Object.values(output);
  for (const group of groups) {
    if (Array.isArray(group)) {
      group.filter(hasContent).forEach((row) => rows.push(row));
    } else if (hasContent(group)) {
      rows.push(group);
    }
  }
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
  collectRows(serializableOutput.crawl, rows);

  const search = serializableOutput.search;
  if (search) {
    const results = Array.isArray(search?.results) ? search.results : Array.isArray(search) ? search : [search];
    results.filter(hasContent).forEach((row: Row) => rows.push(row));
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

  const intervalMs = options.intervalMs ?? REQUEST_INTERVAL_MS;
  const path = `/projects/${encodeURIComponent(projectId)}/tasks/`;

  const parent = await taskadeRequest<{ item: CreatedTask[] }>(token, "POST", path, {
    tasks: [{ content: truncate(title), contentType: "text/plain", placement: "beforeend" }],
  }, options);
  const parentId = parent.item?.[0]?.id;
  if (!parentId) {
    throw new Error("Taskade API error: the run task was not created");
  }

  let created = 0;
  for (let i = 0; i < contents.length; i += TASKS_PER_REQUEST) {
    await sleep(intervalMs);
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
