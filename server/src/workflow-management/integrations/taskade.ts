import { createHash } from "crypto";
import logger from "../../logger";
import Run from "../../models/Run";
import Robot from "../../models/Robot";
import { safeDecrypt } from "../../utils/auth";
import { createTaskadeTasks, getRowsFromRunOutput } from "./taskade-api";

export interface TaskadeUpdateTask {
  robotId: string;
  runId: string;
  // The project that was selected when the run was queued. The run goes to this project.
  projectId: string;
  // A hash of the stored token when the run was queued. A new connection stores a new value.
  connection: string;
}

const MAX_QUEUE_SIZE = 1000;

export let taskadeUpdateTasks: { [runId: string]: TaskadeUpdateTask } = {};
let isProcessingTaskade = false;

// The stored token is encrypted with a random IV, so each connect stores a different value.
export function taskadeConnectionVersion(encryptedToken: string): string {
  return createHash('sha256').update(encryptedToken).digest('hex');
}

// A full queue refuses the new run. It never drops a pending run to make room.
export function addTaskadeUpdateTask(runId: string, task: TaskadeUpdateTask): boolean {
  const currentSize = Object.keys(taskadeUpdateTasks).length;

  if (currentSize >= MAX_QUEUE_SIZE && !taskadeUpdateTasks[runId]) {
    logger.log('warn', `Taskade task queue full (${currentSize}/${MAX_QUEUE_SIZE}), run ${runId} is not queued`);
    return false;
  }

  taskadeUpdateTasks[runId] = task;
  return true;
}

// Queues a run only when its robot has a Taskade token and a project,
// and records that project and that connection with the run.
export async function queueTaskadeUpdate(robotId: string, runId: string): Promise<boolean> {
  const robot = await Robot.findOne({ where: { 'recording_meta.id': robotId }, raw: true });
  if (!robot?.taskade_access_token || !robot.taskade_project_id) {
    return false;
  }

  return addTaskadeUpdateTask(runId, {
    robotId,
    runId,
    projectId: robot.taskade_project_id,
    connection: taskadeConnectionVersion(robot.taskade_access_token),
  });
}

export async function updateTaskade(task: TaskadeUpdateTask) {
  const { robotId, runId, projectId } = task;
  const robot = await Robot.findOne({ where: { 'recording_meta.id': robotId }, raw: true });
  if (!robot) throw new Error(`Robot not found for robotId: ${robotId}`);

  // A removed or new connection after the run was queued: the queued project
  // belongs to the old connection, so the run is not sent.
  if (!robot.taskade_access_token || taskadeConnectionVersion(robot.taskade_access_token) !== task.connection) {
    logger.log('info', `Taskade connection of robot ${robotId} changed after run ${runId} was queued, skipping Taskade update`);
    return;
  }

  const run = await Run.findOne({ where: { runId }, raw: true });
  if (!run) throw new Error(`Run not found for runId: ${runId}`);

  if (run.status !== 'success') {
    logger.log('info', `Run ${runId} status is ${run.status}, skipping Taskade update`);
    return;
  }

  const rows = getRowsFromRunOutput(run.serializableOutput);
  if (rows.length === 0) {
    logger.log('info', `No rows to send to Taskade for run ${runId}`);
    return;
  }

  const finishedAt = run.finishedAt || new Date().toLocaleString();
  const title = `${robot.recording_meta.name}: run of ${finishedAt} (${rows.length} ${rows.length === 1 ? 'row' : 'rows'})`;

  const created = await createTaskadeTasks(
    safeDecrypt(robot.taskade_access_token),
    projectId,
    title,
    rows
  );
  logger.log('info', `Sent ${created} rows of run ${runId} to Taskade project ${projectId}`);
}

// Each run is sent once. A retry after a partial write would create duplicate tasks,
// so failures are logged and not retried. Rate limit responses are retried in taskade-api.ts.
export const processTaskadeUpdates = async () => {
  if (isProcessingTaskade) {
    logger.log('info', 'Taskade processing already in progress, skipping');
    return;
  }

  isProcessingTaskade = true;

  try {
    let runIds = Object.keys(taskadeUpdateTasks);
    while (runIds.length > 0) {
      for (const runId of runIds) {
        const task = taskadeUpdateTasks[runId];
        delete taskadeUpdateTasks[runId];
        if (!task) continue;

        try {
          await updateTaskade(task);
        } catch (error: any) {
          logger.log('error', `Taskade update failed for run ${runId}: ${error.message}`);
        }
      }
      runIds = Object.keys(taskadeUpdateTasks);
    }
  } finally {
    isProcessingTaskade = false;
  }
};
