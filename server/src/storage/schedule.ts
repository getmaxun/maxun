import logger from '../logger';
import Robot from '../models/Robot';

export async function cancelScheduledWorkflow(robotId: string): Promise<boolean> {
  try {
    const robot = await Robot.findOne({ where: { 'recording_meta.id': robotId } });
    if (!robot) return true;

    if (robot.schedule) {
      await robot.update({
        schedule: {
          ...robot.schedule,
          cronExpression: undefined,
          nextRunAt: undefined,
          schedulerClaimedAt: undefined,
        } as any,
      });
    }

    logger.log('info', `Cancelled schedule for robot ${robotId}`);
    return true;
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.log('error', `Failed to cancel scheduled workflow: ${errorMessage}`);
    throw error;
  }
}
