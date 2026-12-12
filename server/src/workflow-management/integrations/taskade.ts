import logger from "../../logger";
import Run from "../../models/Run";
import Robot from "../../models/Robot";
import { safeDecrypt } from "../../utils/auth";
import { createTaskadeTasks, getRowsFromRunOutput } from "./taskade-api";

interface TaskadeUpdateTask {
  robotId: string;
  runId: string;
}

const MAX_QUEUE_SIZE = 1000;

export let taskadeUpdateTasks: { [runId: string]: TaskadeUpdateTask } = {};
let isProcessingTaskade = false;

export function addTaskadeUpdateTask(runId: string, task: TaskadeUpdateTask): boolean {
  const currentSize = Object.keys(taskadeUpdateTasks).length;

  if (currentSize >= MAX_QUEUE_SIZE) {
    logger.log('warn', `Taskade task queue full (${currentSize}/${MAX_QUEUE_SIZE}), dropping oldest task`);
    const oldestKey = Object.keys(taskadeUpdateTasks)[0];
    if (oldestKey) {
      delete taskadeUpdateTasks[oldestKey];
    }
  }

  taskadeUpdateTasks[runId] = task;
  return true;
}

export async function updateTaskade(robotId: string, runId: string) {
  const robot = await Robot.findOne({ where: { 'recording_meta.id': robotId }, raw: true });
  if (!robot) throw new Error(`Robot not found for robotId: ${robotId}`);

  if (!robot.taskade_access_token || !robot.taskade_project_id) {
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
    robot.taskade_project_id,
    title,
    rows
  );
  logger.log('info', `Sent ${created} rows of run ${runId} to Taskade project ${robot.taskade_project_id}`);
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
          await updateTaskade(task.robotId, task.runId);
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
