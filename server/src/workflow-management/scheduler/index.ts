import { v4 as uuid } from "uuid";
import { effectiveJsonOptions, extractScrapeJson, llmConfigFromRecordingMeta } from '../../utils/json-format';
import { createRemoteBrowserForRun, destroyRemoteBrowser } from '../../browser-management/controller';
import logger from '../../logger';
import { browserPool, io as serverIo } from "../../server";
import { addGoogleSheetUpdateTask, processGoogleSheetUpdates } from "../integrations/gsheet";
import Robot from "../../models/Robot";
import Run from "../../models/Run";
import { getDecryptedProxyConfig } from "../../routes/proxy";
import { BinaryOutputService } from "../../storage/mino";
import { capture } from "../../utils/analytics";
import { WorkflowFile } from "maxun-core";
import { Page } from "playwright-core";
import { sendWebhook } from "../../routes/webhook";
import { addAirtableUpdateTask, processAirtableUpdates } from "../integrations/airtable";
import { convertPageToMarkdown, convertPageToHTML, convertPageToLinks, convertPageToRawHtml, convertPageToScreenshot, convertPageToText } from "../../markdownify/scrape";
import { executeBrowserAgent } from "../../sdk/browserAgent";
import { processRobotOutputFormats } from "../../utils/output-post-processor";
import { getRobotScrapeOptions, scrapeTimeoutBudget } from "../../utils/scrapeOptions";
import { safeDecrypt } from "../../utils/auth";
import { getInterpretationFailureReason, hasExpectedRobotOutput, hasRequestedScrapeOutput, noScrapeOutputError } from "../../utils/output-validation";
import { addJob } from '../../storage/graphileWorker';
import { QUEUE_NAMES } from '../../task-runner';
import { compareExtractRunWithPrevious, compareRunOutputsWithPrevious } from '../../utils/run-comparison';

const getRobotTargetUrl = (recording: any): string => {
  const metaUrl = recording?.recording_meta?.url?.trim();
  if (metaUrl) {
    return metaUrl;
  }

  const workflow = recording?.recording?.workflow || [];
  const entryPair = [...workflow].reverse().find((pair: any) =>
    pair?.what?.some((action: any) => action.action === 'goto' && typeof action.args?.[0] === 'string' && action.args[0] !== 'about:blank'),
  );
  const gotoUrl = entryPair?.what?.find((action: any) => action.action === 'goto' && typeof action.args?.[0] === 'string')?.args?.[0]?.trim();
  if (gotoUrl) {
    return gotoUrl;
  }

  const firstWorkflowUrl = workflow.find((pair: any) => typeof pair?.where?.url === 'string' && pair.where.url !== 'about:blank')?.where?.url?.trim();
  return firstWorkflowUrl || '';
};

async function createWorkflowAndStoreMetadata(id: string, userId: string) {
  try {
    const recording = await Robot.findOne({
      where: {
        'recording_meta.id': id
      },
      raw: true
    });

    if (!recording || !recording.recording_meta || !recording.recording_meta.id) {
      return {
        success: false,
        error: 'Recording not found'
      };
    }

    const proxyConfig = await getDecryptedProxyConfig(userId);
    let proxyOptions: any = {};

    if (proxyConfig.proxy_url) {
      proxyOptions = {
        server: proxyConfig.proxy_url,
        ...(proxyConfig.proxy_username && proxyConfig.proxy_password && {
          username: proxyConfig.proxy_username,
          password: proxyConfig.proxy_password,
        }),
      };
    }

    const robotType = (recording.recording_meta as any).type || (recording.recording_meta as any).robotType;
    const isDocRobot = robotType === 'doc-extract' || robotType === 'doc-parse';

    const browserId = isDocRobot ? uuid() : createRemoteBrowserForRun(userId);
    const runId = uuid();

    const run = await Run.create({
      status: 'scheduled',
      name: recording.recording_meta.name,
      robotId: recording.id,
      robotMetaId: recording.recording_meta.id,
      startedAt: new Date().toLocaleString(),
      finishedAt: '',
      browserId,
      interpreterSettings: { maxConcurrency: 1, maxRepeats: 1, debug: true, formats: (recording.recording_meta as any).formats, ...(isDocRobot && { robotType }) },
      log: '',
      runId,
      runByScheduleId: uuid(),
      serializableOutput: {},
      binaryOutput: {},
      retryCount: 0
    });

    const plainRun = run.toJSON();

    try {
      const runScheduledData = {
        runId: plainRun.runId,
        robotMetaId: plainRun.robotMetaId,
        robotName: plainRun.name,
        status: 'scheduled',
        startedAt: plainRun.startedAt,
        runByUserId: plainRun.runByUserId,
        runByScheduleId: plainRun.runByScheduleId,
        runByAPI: plainRun.runByAPI || false,
        browserId: plainRun.browserId
      };
      
      serverIo.of('/queued-run').to(`user-${userId}`).emit('run-scheduled', runScheduledData);
      logger.log('info', `Scheduled run notification sent for run: ${plainRun.runId} to user-${userId}`);
    } catch (socketError: any) {
      logger.log('warn', `Failed to send run-scheduled notification for run ${plainRun.runId}: ${socketError.message}`);
    }

    try {
      await addJob(QUEUE_NAMES.EXECUTE_RUN, {
        userId,
        runId: plainRun.runId,
        browserId,
      }, {
        maxAttempts: 1,
        jobKey: `${QUEUE_NAMES.EXECUTE_RUN}:${plainRun.runId}`,
      });
    } catch (queueError: any) {
      const finishedAt = new Date().toLocaleString();
      await run.update({
        status: 'failed',
        finishedAt,
        log: `Failed to queue scheduled execution job: ${queueError.message}`,
      });

      const failureSocketData = {
        runId: plainRun.runId,
        robotMetaId: plainRun.robotMetaId,
        robotName: plainRun.name,
        status: 'failed',
        finishedAt,
        runByUserId: plainRun.runByUserId,
        runByScheduleId: plainRun.runByScheduleId,
        runByAPI: plainRun.runByAPI || false,
        browserId: plainRun.browserId,
        error: `Failed to queue scheduled execution job: ${queueError.message}`,
      };

      try {
        serverIo.of(browserId).emit('run-completed', failureSocketData);
        serverIo.of('/queued-run').to(`user-${userId}`).emit('run-completed', failureSocketData);
      } catch (socketError: any) {
        logger.log('warn', `Failed to emit queue failure for scheduled run ${plainRun.runId}: ${socketError.message}`);
      }

      if (!isDocRobot) {
        try {
          await destroyRemoteBrowser(browserId, userId);
        } catch (cleanupError: any) {
          logger.log('warn', `Failed to clean up browser ${browserId} after scheduled queue error: ${cleanupError.message}`);
        }
      }

      throw queueError;
    }

    return {
      browserId,
      runId: plainRun.runId,
      isDocRobot,
    }

  } catch (e) {
    const { message } = e as Error;
    logger.log('info', `Error while scheduling a run with id: ${id}`);
    console.log(`Error while scheduling a run with id: ${id}:`, message);
    return {
      success: false,
      error: message,
    };
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${operation} timed out after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);
}

async function triggerIntegrationUpdates(runId: string, robotMetaId: string): Promise<void> {
  try {
    addGoogleSheetUpdateTask(runId, {
      robotId: robotMetaId,
      runId: runId,
      status: 'pending',
      retries: 5,
    });

    addAirtableUpdateTask(runId, {
      robotId: robotMetaId,
      runId: runId,
      status: 'pending',
      retries: 5,
    });

    withTimeout(processAirtableUpdates(), 65000, 'Airtable update')
      .catch(err => logger.log('error', `Airtable update error: ${err.message}`));

    withTimeout(processGoogleSheetUpdates(), 65000, 'Google Sheets update')
      .catch(err => logger.log('error', `Google Sheets update error: ${err.message}`));
  } catch (err: any) {
    logger.log('error', `Failed to update integrations for run: ${runId}: ${err.message}`);
  }
}

function AddGeneratedFlags(workflow: WorkflowFile) {
  const copy = JSON.parse(JSON.stringify(workflow));
  for (let i = 0; i < workflow.workflow.length; i++) {
    copy.workflow[i].what.unshift({
      action: 'flag',
      args: ['generated'],
    });
  }
  return copy;
};

async function executeRun(id: string, userId: string) {
  let browser: any = null;

  try {
    const run = await Run.findOne({ where: { runId: id } });
    if (!run) {
      return {
        success: false,
        error: 'Run not found'
      }
    }

    const plainRun = run.toJSON();

    if (run.status === 'aborted' || run.status === 'aborting') {
      logger.log('info', `Scheduled Run ${id} has status ${run.status}, skipping execution`);
      return {
        success: false,
        error: `Run has status ${run.status}`
      }
    }

    if (run.status === 'queued') {
      logger.log('info', `Scheduled Run ${id} has status 'queued', skipping stale execution - will be handled by recovery`);
      return {
        success: false,
        error: 'Run is queued and will be handled by recovery'
      }
    }

    const retryCount = plainRun.retryCount || 0;
    if (retryCount >= 3) {
      logger.log('warn', `Scheduled Run ${id} has exceeded max retries (${retryCount}/3), marking as failed`);
      const recording = await Robot.findOne({ where: { 'recording_meta.id': plainRun.robotMetaId, userId }, raw: true });

      await run.update({
        status: 'failed',
        finishedAt: new Date().toLocaleString(),
        log: plainRun.log ? `${plainRun.log}\nMax retries exceeded (3/3) - Run failed after multiple attempts.` : `Max retries exceeded (3/3) - Run failed after multiple attempts.`
      });

      try {
        const failureSocketData = {
          runId: plainRun.runId,
          robotMetaId: plainRun.robotMetaId,
          robotName: recording ? recording.recording_meta.name : 'Unknown Robot',
          status: 'failed',
          finishedAt: new Date().toLocaleString()
        };

        serverIo.of(run.browserId).emit('run-completed', failureSocketData);
        serverIo.of('/queued-run').to(`user-${userId}`).emit('run-completed', failureSocketData);
      } catch (socketError: any) {
        logger.log('warn', `Failed to emit failure event in main catch: ${socketError.message}`);
      }

      return {
        success: false,
        error: 'Max retries exceeded'
      }
    }

    const recording = await Robot.findOne({ where: { 'recording_meta.id': plainRun.robotMetaId }, raw: true });
    if (!recording) {
      return {
        success: false,
        error: 'Recording not found'
      }
    }

    browser = browserPool.getRemoteBrowser(plainRun.browserId);
    if (!browser) {
      throw new Error('Could not access browser');
    }

    let currentPage = await browser.getCurrentPage();
    if (!currentPage) {
      throw new Error('Could not create a new page');
    }

    if (recording.recording_meta.type === 'scrape') {
      logger.log('info', `Executing scrape robot for scheduled run ${id}`);

      const overrideFormats = run.interpreterSettings?.formats;
      const rawFormats = Array.isArray(overrideFormats) && overrideFormats.length > 0 ? overrideFormats : recording.recording_meta.formats;
      const formats = rawFormats && rawFormats.length > 0 ? rawFormats : ['markdown'];

      await run.update({
        status: 'running',
        log: `Converting page to: ${formats.join(', ')}`
      });

      try {
        const runStartedData = {
          runId: plainRun.runId,
          robotMetaId: plainRun.robotMetaId,
          robotName: recording.recording_meta.name,
          status: 'running',
          startedAt: plainRun.startedAt
        };

        serverIo.of('/queued-run').to(`user-${userId}`).emit('run-started', runStartedData);
        logger.log(
          'info',
          `Markdown robot run started notification sent for run: ${plainRun.runId} to user-${userId}`
        );
      } catch (socketError: any) {
        logger.log(
          'warn',
          `Failed to send run-started notification for markdown robot run ${plainRun.runId}: ${socketError.message}`
        );
      }

      try {
        const url = getRobotTargetUrl(recording);
        if (!url) {
          throw new Error('No URL specified for markdown robot');
        }

        let markdown = '';
        let html = '';
        let text = '';
        const serializableOutput: any = {};
        const binaryOutput: any = {};

        const scrapeOptions = getRobotScrapeOptions(recording);

        // Leave room for a longer navigation timeout and the extra wait.
        const SCRAPE_TIMEOUT = scrapeTimeoutBudget(scrapeOptions);

        if (formats.includes("screenshot-visible")) {
          const screenshotPromise = convertPageToScreenshot(url, currentPage, false, scrapeOptions);
          const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`Screenshot conversion timed out after ${SCRAPE_TIMEOUT/1000}s`)), SCRAPE_TIMEOUT);
          });
          const screenshotBuffer = await Promise.race([screenshotPromise, timeoutPromise]);

          if (!binaryOutput['screenshot-visible']) {
            binaryOutput['screenshot-visible'] = {
              data: screenshotBuffer.toString('base64'),
              mimeType: 'image/png'
            };
          }
        }

        if (formats.includes("screenshot-fullpage")) {
          const screenshotPromise = convertPageToScreenshot(url, currentPage, true, scrapeOptions);
          const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`Screenshot conversion timed out after ${SCRAPE_TIMEOUT/1000}s`)), SCRAPE_TIMEOUT);
          });
          const screenshotBuffer = await Promise.race([screenshotPromise, timeoutPromise]);

          if (!binaryOutput['screenshot-fullpage']) {
            binaryOutput['screenshot-fullpage'] = {
              data: screenshotBuffer.toString('base64'),
              mimeType: 'image/png'
            };
          }
        }
        
        if (formats.includes("text")) {
          const textPromise = convertPageToText(url, currentPage, scrapeOptions);
          const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`Text conversion timed out after ${SCRAPE_TIMEOUT/1000}s`)), SCRAPE_TIMEOUT);
          });
          text = await Promise.race([textPromise, timeoutPromise]);
          if (text) serializableOutput.text = [{ content: text }];
        }

        if (formats.includes("markdown") || formats.includes("summary") || formats.includes("json")) {
          try {
            const markdownPromise = convertPageToMarkdown(url, currentPage, scrapeOptions);
            const timeoutPromise = new Promise<never>((_, reject) => {
              setTimeout(() => reject(new Error(`Markdown conversion timed out after ${SCRAPE_TIMEOUT/1000}s`)), SCRAPE_TIMEOUT);
            });
            markdown = await Promise.race([markdownPromise, timeoutPromise]);
            if (markdown && markdown.trim().length > 0 && formats.includes("markdown")) {
              serializableOutput.markdown = [{ content: markdown }];
            }
          } catch (error: any) {
            logger.log('warn', `Markdown conversion failed for scheduled run ${plainRun.runId}: ${error.message}`);
          }
        }

        if (formats.includes("summary")) {
          try {
            if (!markdown) {
              markdown = await Promise.race([
                convertPageToMarkdown(url, currentPage, scrapeOptions),
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Markdown timed out`)), SCRAPE_TIMEOUT))
              ]);
            }
            if (markdown && markdown.trim().length > 0) {
              const { summarizeMarkdown } = require('../../utils/summarizer');
              const llmConfig = {
                provider: ((recording.recording_meta as any).promptLlmProvider || 'ollama') as 'anthropic' | 'openai' | 'ollama',
                model: (recording.recording_meta as any).promptLlmModel as string | undefined,
                apiKey: (recording.recording_meta as any).promptLlmApiKey ? safeDecrypt((recording.recording_meta as any).promptLlmApiKey) : undefined,
                baseUrl: (recording.recording_meta as any).promptLlmBaseUrl as string | undefined,
              };
              const summaryText = await summarizeMarkdown(markdown, llmConfig);
              serializableOutput.summary = [{ content: summaryText }];
            }
          } catch (error: any) {
            logger.log('warn', `Summary generation failed for scheduled run ${plainRun.runId}: ${error.message}`);
          }
        }

        if (formats.includes("json")) {
          try {
            if (!markdown) {
              markdown = await Promise.race([
                convertPageToMarkdown(url, currentPage, scrapeOptions),
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Markdown timed out`)), SCRAPE_TIMEOUT))
              ]);
            }
          } catch (error: any) {
            logger.log('warn', `Markdown capture for JSON failed for run ${plainRun.runId}: ${error.message}`);
          }
          if (markdown && markdown.trim().length > 0) {
            // Failures give json null and a warning; the run keeps its other formats.
            serializableOutput.json = await extractScrapeJson(
              markdown,
              effectiveJsonOptions(recording.recording_meta, (plainRun.interpreterSettings as any)?.jsonOptions),
              llmConfigFromRecordingMeta(recording.recording_meta, safeDecrypt),
              { url }
            );
          }
        }

        if (formats.includes("html")) {
          const htmlPromise = convertPageToHTML(url, currentPage, scrapeOptions);
          const timeoutPromise = new Promise<never>((_, reject) => {
            setTimeout(() => reject(new Error(`HTML conversion timed out after ${SCRAPE_TIMEOUT/1000}s`)), SCRAPE_TIMEOUT);
          });
          html = await Promise.race([htmlPromise, timeoutPromise]);
          serializableOutput.html = [{ content: html }];
        }

        if (formats.includes('rawHtml')) {
          try {
            const rawHtml = await Promise.race([
              convertPageToRawHtml(url, currentPage, scrapeOptions),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Raw HTML capture timed out after ${SCRAPE_TIMEOUT / 1000}s`)), SCRAPE_TIMEOUT)),
            ]);
            if (rawHtml && rawHtml.trim().length > 0) {
              serializableOutput.rawHtml = [{ content: rawHtml }];
            }
          } catch (error: any) {
            logger.log('warn', `Raw HTML capture failed for scheduled run ${plainRun.runId}: ${error.message}`);
          }
        }

        if (formats.includes('links')) {
          try {
            const links = await Promise.race([
              convertPageToLinks(url, currentPage, scrapeOptions),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Links extraction timed out`)), SCRAPE_TIMEOUT))
            ]);
            if (links && links.length > 0) {
              serializableOutput.links = links.map((link: string) => ({ url: link }));
            }
          } catch (error: any) {
            logger.log('warn', `Links extraction failed for run ${plainRun.runId}: ${error.message}`);
          }
        }

        const promptInstructions = (recording.recording_meta as any).promptInstructions as string | undefined;
        if (promptInstructions && currentPage) {
          try {
            const llmConfig = {
              provider: ((recording.recording_meta as any).promptLlmProvider || 'ollama') as 'anthropic' | 'openai' | 'ollama',
              model: (recording.recording_meta as any).promptLlmModel as string | undefined,
              apiKey: (recording.recording_meta as any).promptLlmApiKey ? safeDecrypt((recording.recording_meta as any).promptLlmApiKey) : undefined,
              baseUrl: (recording.recording_meta as any).promptLlmBaseUrl as string | undefined,
            };
            logger.log('info', `Running smart query for scheduled scrape run ${plainRun.runId}`);
            const promptInstructions = run.interpreterSettings?.promptInstructions || (recording.recording_meta as any).promptInstructions as string | undefined;
            if (promptInstructions) {
              const agentResult = await executeBrowserAgent(currentPage, promptInstructions, llmConfig);
              serializableOutput.promptResult = [{ content: agentResult.result, steps: agentResult.steps, success: agentResult.success }];
              logger.log('info', `Smart query completed for scheduled scrape run ${plainRun.runId}`);
            }
          } catch (agentErr: any) {
            logger.log('warn', `Smart query failed for scheduled scrape run ${plainRun.runId}: ${agentErr.message}`);
            serializableOutput.promptResult = [{ content: `Smart query failed: ${agentErr.message}`, steps: [] }];
          }
        }
        
        // Every requested capture failed: report the run as failed, not as an empty success.
        if (!hasRequestedScrapeOutput(formats, serializableOutput, binaryOutput)) {
          throw noScrapeOutputError(formats);
        }

        const [stillRunningCount] = await Run.update({
          log: `${formats.join(', ')} conversion completed successfully`,
          hasChanges: false,
        }, {
          where: { id: run.id, status: 'running' },
        });
        if (stillRunningCount === 0) {
          logger.log('info', `Scheduled run ${plainRun.runId} left running state before results could be finalized`);
          return false;
        }

        let hasChanges = false;
        const binaryOutputService = new BinaryOutputService('maxun-run-screenshots');
        if ((recording.recording_meta as any).compareRuns) {
          capture('maxun-oss-monitoring-used', { robotType: 'scrape', source: 'scheduled' });
          try {
            const comparison = await compareRunOutputsWithPrevious(run, serializableOutput);
            hasChanges = comparison.hasChanges;

            serializableOutput._comparison = {
              changedFormats: comparison.changedFormats,
            };

            if (comparison.previousRun && hasChanges) {
              logger.log('info', `Scheduled run ${plainRun.runId} has changes compared to previous run ${comparison.previousRun.runId}`);
            }
          } catch (compareError: any) {
            logger.log('warn', `Run comparison failed for scheduled run ${plainRun.runId}: ${compareError.message}`);
          }
        }

        let uploadedBinaryOutput: Record<string, string> = {};
        if (Object.keys(binaryOutput).length > 0) {
          uploadedBinaryOutput = await binaryOutputService.uploadAndStoreBinaryOutput(run, binaryOutput);
        }

        const finishedAt = new Date().toLocaleString();
        const [finalizedCount] = await Run.update({
          status: 'success',
          finishedAt,
          hasChanges,
          serializableOutput: { ...serializableOutput },
          binaryOutput: uploadedBinaryOutput,
        }, {
          where: { id: run.id, status: 'running' },
        });
        if (finalizedCount === 0) {
          logger.log('info', `Scheduled run ${plainRun.runId} left running state while results were being finalized; success was not published`);
          return false;
        }

        logger.log('info', `Markdown robot execution completed for scheduled run ${id}`);

        // Run-completed socket notifications
        try {
          const completionData = {
            runId: plainRun.runId,
            robotMetaId: plainRun.robotMetaId,
            robotName: recording.recording_meta.name,
            status: 'success',
            finishedAt,
            hasChanges,
          };

          serverIo.of(plainRun.browserId).emit('run-completed', completionData);
          serverIo.of('/queued-run').to(`user-${userId}`).emit('run-completed', completionData);
        } catch (socketError: any) {
          logger.log(
            'warn',
            `Failed to send run-completed notification for markdown robot run ${id}: ${socketError.message}`
          );
        }

        // Webhook payload
        const webhookPayload: any = {
          robot_id: plainRun.robotMetaId,
          run_id: plainRun.runId,
          robot_name: recording.recording_meta.name,
          status: 'success',
          started_at: plainRun.startedAt,
          finished_at: new Date().toLocaleString(),
          metadata: {
            browser_id: plainRun.browserId,
            user_id: userId,
          }
        };

        if (formats.includes('markdown')) webhookPayload.markdown = markdown;
        if (formats.includes('html')) webhookPayload.html = html;
        if (serializableOutput.summary) webhookPayload.summary = serializableOutput.summary[0]?.content || '';
        if (Array.isArray(serializableOutput.json)) {
          webhookPayload.json = serializableOutput.json[0]?.content ?? null;
          if (serializableOutput.json[0]?.warning) webhookPayload.warning = serializableOutput.json[0].warning;
        }
        if (uploadedBinaryOutput['screenshot-visible']) webhookPayload.screenshot_visible = uploadedBinaryOutput['screenshot-visible'];
        if (uploadedBinaryOutput['screenshot-fullpage']) webhookPayload.screenshot_fullpage = uploadedBinaryOutput['screenshot-fullpage'];

        try {
          await sendWebhook(plainRun.robotMetaId, 'run_completed', webhookPayload);
          logger.log(
            'info',
            `Webhooks sent successfully for markdown robot scheduled run ${plainRun.runId}`
          );
        } catch (webhookError: any) {
          logger.log(
            'warn',
            `Failed to send webhooks for markdown robot run ${plainRun.runId}: ${webhookError.message}`
          );
        }

        capture("maxun-oss-run-created", {
          runId: plainRun.runId,
          user_id: userId,
          status: "success",
          robot_type: "scrape",
          formats,
          source: "scheduled"
        });

        await destroyRemoteBrowser(plainRun.browserId, userId);

        return true;

      } catch (error: any) {
        logger.log('error', `${formats.join(', ')} conversion failed for scheduled run ${id}: ${error.message}`);

        await run.update({
          status: 'failed',
          finishedAt: new Date().toLocaleString(),
          log: `${formats.join(', ')} conversion failed: ${error.message}`,
        });

        try {
          const failureData = {
            runId: plainRun.runId,
            robotMetaId: plainRun.robotMetaId,
            robotName: recording.recording_meta.name,
            status: 'failed',
            finishedAt: new Date().toLocaleString()
          };

          serverIo.of(plainRun.browserId).emit('run-completed', failureData);
          serverIo.of('/queued-run').to(`user-${userId}`).emit('run-completed', failureData);
        } catch (socketError: any) {
          logger.log(
            'warn',
            `Failed to send run-failed notification for markdown robot run ${id}: ${socketError.message}`
          );
        }

        capture("maxun-oss-run-created", {
          runId: plainRun.runId,
          user_id: userId,
          status: "failed",
          robot_type: "scrape",
          formats,
          source: "scheduled"
        });

        await destroyRemoteBrowser(plainRun.browserId, userId);

        throw error;
      }
    }

    await run.update({ status: 'running' });
    plainRun.status = 'running';

    try {
      const runStartedData = {
        runId: plainRun.runId,
        robotMetaId: plainRun.robotMetaId,
        robotName: recording ? recording.recording_meta.name : 'Unknown Robot',
        status: 'running',
        startedAt: plainRun.startedAt
      };

      serverIo.of('/queued-run').to(`user-${userId}`).emit('run-started', runStartedData);
      logger.log('info', `Run started notification sent for run: ${plainRun.runId} to user-${userId}`);
    } catch (socketError: any) {
      logger.log('warn', `Failed to send run-started notification for run ${plainRun.runId}: ${socketError.message}`);
    }

    const workflow = AddGeneratedFlags(recording.recording);
    
    // Set run ID for real-time data persistence
    browser.interpreter.setRunId(id);
    
    const INTERPRETATION_TIMEOUT = 600000;

    const interpretationPromise = browser.interpreter.InterpretRecording(
      workflow, currentPage, (newPage: Page) => currentPage = newPage, plainRun.interpreterSettings
    );

    const timeoutPromise = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`Workflow interpretation timed out after ${INTERPRETATION_TIMEOUT/1000}s`)), INTERPRETATION_TIMEOUT);
    });

    const interpretationInfo = await Promise.race([interpretationPromise, timeoutPromise]);

    const finalRun = await Run.findByPk(run.id);
    const categorizedOutput = {
      scrapeSchema: finalRun?.serializableOutput?.scrapeSchema || {},
      scrapeList: finalRun?.serializableOutput?.scrapeList || {},
      crawl: finalRun?.serializableOutput?.crawl || {},
      search: finalRun?.serializableOutput?.search || {}
    };

    let binaryOutput: Record<string, any> = {
      ...(interpretationInfo.binaryOutput || {})
    };

    const robotType = recording.recording_meta.type;
    const outputFormats = (recording.recording_meta as any).formats as string[] | undefined;

    if (robotType === 'crawl' || robotType === 'search') {
      const processedOutput = await processRobotOutputFormats({
        robotType,
        scrapeOptions: getRobotScrapeOptions(recording),
        outputFormats,
        jsonOptions: effectiveJsonOptions(recording.recording_meta, undefined),
        categorizedOutput: {
          crawl: categorizedOutput.crawl as Record<string, any>,
          search: categorizedOutput.search as Record<string, any>,
        },
        initialBinaryOutput: binaryOutput,
        llmConfig: {
          provider: ((recording.recording_meta as any).promptLlmProvider || 'ollama') as 'anthropic' | 'openai' | 'ollama',
          model: (recording.recording_meta as any).promptLlmModel as string | undefined,
          apiKey: (recording.recording_meta as any).promptLlmApiKey ? safeDecrypt((recording.recording_meta as any).promptLlmApiKey) : undefined,
          baseUrl: (recording.recording_meta as any).promptLlmBaseUrl as string | undefined,
        },
      });

      categorizedOutput.crawl = processedOutput.categorizedOutput.crawl;
      categorizedOutput.search = processedOutput.categorizedOutput.search;
      binaryOutput = processedOutput.binaryOutput;

      await run.update({
        serializableOutput: {
          ...(finalRun?.serializableOutput || {}),
          crawl: categorizedOutput.crawl,
          search: categorizedOutput.search,
        }
      });

      const hasOutput = hasExpectedRobotOutput(robotType, {
        crawl: categorizedOutput.crawl as Record<string, any>,
        search: categorizedOutput.search as Record<string, any>
      });

      if (!hasOutput) {
        const humanRobotType = robotType.charAt(0).toUpperCase() + robotType.slice(1);
        const fallbackReason = `${humanRobotType} run completed without producing output data`;
        throw new Error(getInterpretationFailureReason(interpretationInfo.log, fallbackReason));
      }
    }

    const finalSerializableOutput: any = {
      ...(finalRun?.serializableOutput || {}),
      crawl: categorizedOutput.crawl,
      search: categorizedOutput.search,
    };
    let hasChanges = false;
    const binaryOutputService = new BinaryOutputService('maxun-run-screenshots');
    if (robotType === 'extract' && (recording.recording_meta as any).compareRuns) {
      capture('maxun-oss-monitoring-used', { robotType: 'extract', source: 'scheduled' });
      const comparison = await compareExtractRunWithPrevious(run, finalSerializableOutput);
      hasChanges = comparison.hasChanges;
      finalSerializableOutput._comparison = {
        changedFormats: comparison.changedFormats,
      };
    }

    const uploadedBinaryOutput = Object.keys(binaryOutput).length > 0
      ? await binaryOutputService.uploadAndStoreBinaryOutput(run, binaryOutput)
      : {};

    await destroyRemoteBrowser(plainRun.browserId, userId);

    const finishedAt = new Date().toLocaleString();
    const [finalizedCount] = await Run.update({
      status: 'success',
      finishedAt,
      log: interpretationInfo.log.join('\n'),
      binaryOutput: uploadedBinaryOutput,
      serializableOutput: finalSerializableOutput,
      hasChanges,
    }, {
      where: { id: run.id, status: 'running' },
    });
    if (finalizedCount === 0) {
      logger.log('info', `Scheduled run ${plainRun.runId} left running state while results were being finalized; success was not published`);
      return false;
    }

    // Get metrics from persisted data for analytics and webhooks
    let totalSchemaItemsExtracted = 0;
    let totalListItemsExtracted = 0;
    let extractedScreenshotsCount = Object.keys(uploadedBinaryOutput).length;
    
    if (categorizedOutput) {
      if (categorizedOutput.scrapeSchema) {
        Object.values(categorizedOutput.scrapeSchema).forEach((schemaResult: any) => {
          if (Array.isArray(schemaResult)) {
            totalSchemaItemsExtracted += schemaResult.length;
          } else if (schemaResult && typeof schemaResult === 'object') {
            totalSchemaItemsExtracted += 1;
          }
        });
      }
      
      if (categorizedOutput.scrapeList) {
        Object.values(categorizedOutput.scrapeList).forEach((listResult: any) => {
          if (Array.isArray(listResult)) {
            totalListItemsExtracted += listResult.length;
          }
        });
      }
    }

    const totalRowsExtracted = totalSchemaItemsExtracted + totalListItemsExtracted;

    capture(
      'maxun-oss-run-created',
      {
        runId: id,
        created_at: new Date().toISOString(),
        status: 'success',
        totalRowsExtracted,
        schemaItemsExtracted: totalSchemaItemsExtracted,
        listItemsExtracted: totalListItemsExtracted,
        extractedScreenshotsCount,
        is_llm: (recording.recording_meta as any).isLLM,
        source: 'scheduled'
      }
    );

    try {
      const completionData = {
        runId: plainRun.runId,
        robotMetaId: plainRun.robotMetaId,
        robotName: recording.recording_meta.name,
        status: 'success',
        finishedAt,
        hasChanges,
      };

      serverIo.of(plainRun.browserId).emit('run-completed', completionData);
      serverIo.of('/queued-run').to(`user-${userId}`).emit('run-completed', completionData);
    } catch (emitError: any) {
      logger.log('warn', `Failed to emit success event: ${emitError.message}`);
    }

    const webhookPayload = {
      robot_id: plainRun.robotMetaId,
      run_id: plainRun.runId,
      robot_name: recording.recording_meta.name,
      status: 'success',
      started_at: plainRun.startedAt,
      finished_at: new Date().toLocaleString(),
      extracted_data: {
        captured_texts: Object.keys(categorizedOutput.scrapeSchema || {}).length > 0
          ? Object.entries(categorizedOutput.scrapeSchema).reduce((acc, [name, value]) => {
              acc[name] = Array.isArray(value) ? value : [value];
              return acc;
            }, {} as Record<string, any[]>)
          : {},
        captured_lists: categorizedOutput.scrapeList,
        crawl_data: categorizedOutput.crawl,
        search_data: categorizedOutput.search,
        captured_texts_count: totalSchemaItemsExtracted,
        captured_lists_count: totalListItemsExtracted,
        screenshots_count: extractedScreenshotsCount
      },
      metadata: {
        browser_id: plainRun.browserId,
        user_id: userId,
      }
    };

    try {
      await sendWebhook(plainRun.robotMetaId, 'run_completed', webhookPayload);
      logger.log('info', `Webhooks sent successfully for completed run ${plainRun.runId}`);
    } catch (webhookError: any) {
      logger.log('error', `Failed to send webhooks for run ${plainRun.runId}: ${webhookError.message}`);
    }

    await triggerIntegrationUpdates(plainRun.runId, plainRun.robotMetaId);
    return true;
  } catch (error: any) {
    logger.log('info', `Error while running a robot with id: ${id} - ${error.message}`);
    const run = await Run.findOne({ where: { runId: id } });
    if (run) {
      if (browser) {
        try {
          if (browser.interpreter) {
            await browser.interpreter.clearState();
          }
          await destroyRemoteBrowser(run.browserId, userId);
        } catch (cleanupError: any) {
          logger.error(`Failed to cleanup browser in error handler: ${cleanupError.message}`);
        }
      }

      await run.update({
        status: 'failed',
        finishedAt: new Date().toLocaleString(),
      });

      const recording = await Robot.findOne({ where: { 'recording_meta.id': run.robotMetaId }, raw: true });

      // Trigger webhooks for run failure
      const failedWebhookPayload = {
        robot_id: run.robotMetaId,
        run_id: run.runId,
        robot_name: recording ? recording.recording_meta.name : 'Unknown Robot',
        status: 'failed',
        started_at: run.startedAt,
        finished_at: new Date().toLocaleString(),
        error: {
          message: error.message,
          stack: error.stack,
          type: error.name || 'ExecutionError'
        },
        metadata: {
          browser_id: run.browserId,
          user_id: userId,
        }
      };

      try {
        await sendWebhook(run.robotMetaId, 'run_failed', failedWebhookPayload);
        logger.log('info', `Failure webhooks sent successfully for run ${run.runId}`);
      } catch (webhookError: any) {
        logger.log('error', `Failed to send failure webhooks for run ${run.runId}: ${webhookError.message}`);
      }

      try {
        const failureSocketData = {
          runId: run.runId,
          robotMetaId: run.robotMetaId,
          robotName: recording ? recording.recording_meta.name : 'Unknown Robot',
          status: 'failed',
          finishedAt: new Date().toLocaleString()
        };

        serverIo.of(run.browserId).emit('run-completed', failureSocketData);
        serverIo.of('/queued-run').to(`user-${userId}`).emit('run-completed', failureSocketData);
      } catch (socketError: any) {
        logger.log('warn', `Failed to emit failure event in main catch: ${socketError.message}`);
      }
      capture(
        'maxun-oss-run-created',
        {
          runId: id,
          created_at: new Date().toISOString(),
          status: 'failed',
          is_llm: (recording?.recording_meta as any)?.isLLM,
          source: 'scheduled'
        }
      );
    }
    return false;
  }
}

export async function handleRunRecording(id: string, userId: string) {
  try {
    const result = await createWorkflowAndStoreMetadata(id, userId);
    const { runId: newRunId, isDocRobot } = result as any;

    if (!newRunId || !userId) {
      throw new Error('runId or userId is undefined');
    }

    if (isDocRobot) {
      logger.log('info', `Doc robot scheduled run ${newRunId} queued without browser`);
    }

    logger.log('info', `Running robot: ${id}`);

    return newRunId;

  } catch (error: any) {
    logger.error('Error running recording:', error);
  }
}

export { createWorkflowAndStoreMetadata };
