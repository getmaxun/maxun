import Interpreter, { WorkflowFile } from "maxun-core";
import logger from "../../logger";
// Swap maxun-core's bundled HTML → Markdown converter for main-content isolation.
import "../../markdownify/markdown";
import { Socket } from "socket.io";
import { Page } from "playwright-core";
import { InterpreterSettings } from "../../types";
import { decrypt } from "../../utils/auth";
import { checkRequestUrl } from "../../utils/navigation-guard";
import { findCaptureGroup } from "../../utils/captureGroup";
import Run from "../../models/Run";
import { BinaryOutputService } from "../../storage/mino";

/**
 * Decrypts any encrypted inputs in the workflow. If checkLimit is true, it will also handle the limit validation for scrapeList action.
 * @param workflow The workflow to decrypt.
 * @param checkLimit If true, it will handle the limit validation for scrapeList action.
 */
function processWorkflow(workflow: WorkflowFile, checkLimit: boolean = false): WorkflowFile {
  const processedWorkflow = JSON.parse(JSON.stringify(workflow)) as WorkflowFile;

  processedWorkflow.workflow.forEach((pair) => {
    pair.what.forEach((action) => {
      if (action.action === 'scrapeList' && checkLimit && Array.isArray(action.args) && action.args.length > 0) {
        const scrapeConfig = action.args[0];
        if (scrapeConfig && typeof scrapeConfig === 'object' && 'limit' in scrapeConfig) {
          if (typeof scrapeConfig.limit === 'number' && scrapeConfig.limit > 5) {
            scrapeConfig.limit = 5;
          }
        }
      }

      if ((action.action === 'type' || action.action === 'press') && Array.isArray(action.args) && action.args.length > 1) {
        try {
          const encryptedValue = action.args[1];
          if (typeof encryptedValue === 'string') {
            const decryptedValue = decrypt(encryptedValue);
            action.args[1] = decryptedValue;
          } else {
            logger.log('error', 'Encrypted value is not a string');
            action.args[1] = '';
          }
        } catch (error: unknown) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.log('error', `Failed to decrypt input value: ${errorMessage}`);
          action.args[1] = '';
        }
      }
    });
  });

  return processedWorkflow;
}

/**
 * This class implements the main interpretation functions.
 * It holds some information about the current interpretation process and
 * registers to some events to allow the client (frontend) to interact with the interpreter.
 * It uses the [maxun-core](https://www.npmjs.com/package/maxun-core)
 * library to interpret the workflow.
 * @category WorkflowManagement
 */
export class WorkflowInterpreter {
  /**
   * Socket.io socket instance enabling communication with the client (frontend) side.
   * @private
   */
  private socket: Socket;

  /**
   * True if the interpretation is paused.
   */
  public interpretationIsPaused: boolean = false;

  /**
   * The instance of the {@link Interpreter} class used to interpret the workflow.
   * From maxun-core.
   * @private
   */
  private interpreter: Interpreter | null = null;

  /**
   * An id of the currently interpreted pair in the workflow.
   * @private
   */
  private activeId: number | null = null;

  /**
   * An array of debug messages emitted by the {@link Interpreter}.
   */
  public debugMessages: string[] = [];

  /**
   * Storage for different types of serializable data
   */
  public serializableDataByType: {
    scrapeSchema: Record<string, any>;
    scrapeList: Record<string, any>;
    crawl: Record<string, any>;
    search: Record<string, any>;
    [key: string]: any;
  } = {
    scrapeSchema: {},
    scrapeList: {},
    crawl: {},
    search: {},
  };

  private currentActionName: string | null = null;

  /**
   * Track the current action type being processed
   */
  private currentActionType: string | null = null;

  /**
   * An array of all the binary data extracted from the run.
   */
  public binaryData: { name: string; mimeType: string; data: string }[] = [];

  /**
   * Track current scrapeList index
   */
  private currentScrapeListIndex: number = 0;

  /**
   * Track action counts to generate unique names
   */
  private actionCounts: Record<string, number> = {};

  /**
   * Track used action names to prevent duplicates
   */
  private usedActionNames: Set<string> = new Set();

  /**
   * Current run ID for real-time persistence
   */
  private currentRunId: string | null = null;

  /**
   * Batched persistence system for performance optimization
   */
  private persistenceBuffer: Array<{
    actionType: string;
    data: any;
    listIndex?: number;
    timestamp: number;
    creditValidated: boolean;
  }> = [];

  private persistenceTimer: NodeJS.Timeout | null = null;
  private persistenceRetryTimer: NodeJS.Timeout | null = null;
  private readonly BATCH_SIZE = 5;
  private readonly BATCH_TIMEOUT = 3000;
  private readonly MAX_PERSISTENCE_RETRIES = 3;
  private persistenceInProgress = false;
  private persistenceRetryCount = 0;

  /**
   * Tracks, per crawl/search action name, how many result items have already been sent for
   * persistence. maxun-core's per-page callback always delivers the FULL cumulative array (so
   * the in-memory cache and socket broadcast below stay simple), but persisting the full array
   * on every single page write is O(n^2) total bytes over a run (page 1 re-sent on every write
   * after it). This lets us slice off just the new items before they reach the persistence
   * buffer / Postgres, while everything else keeps behaving exactly as before. Keyed by
   * `${actionType}:${actionName}` and reset per-run in clearState().
   */
  private lastPersistedResultCount: Record<string, number> = {};

  /**
   * An array of id's of the pairs from the workflow that are about to be paused.
   * As "breakpoints".
   * @private
   */
  private breakpoints: boolean[] = [];

  /**
   * Callback to resume the interpretation after a pause.
   * @private
   */
  private interpretationResume: (() => void) | null = null;

  /**
   * A public constructor taking a socket instance for communication with the client.
   * @param socket Socket.io socket instance enabling communication with the client (frontend) side.
   * @param runId Optional run ID for real-time data persistence
   * @constructor
   */
  constructor(socket: Socket, runId?: string) {
    this.socket = socket;
    this.currentRunId = runId || null;
  }

  /**
   * Broadcasts an event to all clients connected to this socket's namespace.
   * Falls back to direct socket emit if namespace is unavailable.
   * Used in run mode so all frontend components receive events.
   * @private
   */
  private broadcastToNamespace(event: string, ...args: any[]): void {
    try {
      if (this.socket?.nsp) {
        this.socket.nsp.emit(event, ...args);
      } else {
        this.socket.emit(event, ...args);
      }
    } catch (error: any) {
      logger.warn(`Failed to broadcast event ${event}: ${error.message}`);
    }
  }

  /**
   * Removes pausing-related socket listeners to prevent memory leaks
   * Must be called before re-registering listeners or during cleanup
   * @private
   */
  private removePausingListeners(): void {
    try {
      this.socket.removeAllListeners('pause');
      this.socket.removeAllListeners('resume');
      this.socket.removeAllListeners('step');
      this.socket.removeAllListeners('breakpoints');
      logger.log('debug', 'Removed pausing socket listeners');
    } catch (error: any) {
      logger.warn(`Error removing pausing listeners: ${error.message}`);
    }
  }

  /**
   * Subscribes to the events that are used to control the interpretation.
   * The events are pause, resume, step and breakpoints.
   * Step is used to interpret a single pair and pause on the other matched pair.
   * @returns void
   */
  public subscribeToPausing = () => {
    this.removePausingListeners();

    this.socket.on('pause', () => {
      this.interpretationIsPaused = true;
    });
    this.socket.on('resume', () => {
      this.interpretationIsPaused = false;
      if (this.interpretationResume) {
        this.interpretationResume();
        this.socket.emit('log', '----- The interpretation has been resumed -----', false);
      } else {
        logger.log('debug', "Resume called but no resume function is set");
      }
    });
    this.socket.on('step', () => {
      if (this.interpretationResume) {
        this.interpretationResume();
      } else {
        logger.log('debug', "Step called but no resume function is set");
      }
    });
    this.socket.on('breakpoints', (data: boolean[]) => {
      logger.log('debug', "Setting breakpoints: " + data);
      this.breakpoints = data
    });
  }

  /**
   * Sets up the instance of {@link Interpreter} and interprets
   * the workflow inside the recording editor.
   * Cleans up this interpreter instance after the interpretation is finished.
   * @param workflow The workflow to interpret.
   * @param page The page instance used to interact with the browser.
   * @param updatePageOnPause A callback to update the page after a pause.
   * @returns {Promise<void>}
   */
  public interpretRecordingInEditor = async (
    workflow: WorkflowFile,
    page: Page,
    updatePageOnPause: (page: Page) => void,
    settings: InterpreterSettings,
  ) => {
    const params = settings.params ? settings.params : null;
    delete settings.params;
    
    const processedWorkflow = processWorkflow(workflow, true);
  
    const options = {
      ...settings,
      mode: 'editor',
      // Requests the engine fetches itself (custom-header crawl / search
      // requests) bypass the context's navigation guard, so it checks them here.
      requestGuard: checkRequestUrl,
      debugChannel: {
        activeId: (id: any) => {
          this.activeId = id;
          this.socket.emit('activePairId', id);
        },
        debugMessage: (msg: any) => {
          this.debugMessages.push(`[${new Date().toLocaleString()}] ` + msg);
          this.socket.emit('log', msg)
        },
        setActionType: (type: string) => {
          this.currentActionType = type;
        }
      },
      serializableCallback: async (data: any) => {
        if (this.currentActionType === 'scrapeSchema') {
          const cumulativeScrapeSchemaData = Array.isArray(data) && data.length > 0 ? data : [data];
          
          if (cumulativeScrapeSchemaData.length > 0) {
            await this.persistDataToDatabase('scrapeSchema', cumulativeScrapeSchemaData);
          }

          if (Array.isArray(data) && data.length > 0) {
            this.socket.emit('serializableCallback', { 
              type: 'captureText', 
              data 
            });
          } else {
            this.socket.emit('serializableCallback', { 
              type: 'captureText', 
              data : [data]
            });
          }
        } else if (this.currentActionType === 'scrapeList') {
          if (data && Array.isArray(data) && data.length > 0) {
            await this.persistDataToDatabase('scrapeList', data, this.currentScrapeListIndex);
          }

          this.socket.emit('serializableCallback', { 
            type: 'captureList', 
            data 
          });
        } 
      },
      binaryCallback: async (data: string, mimetype: string) => {
        const binaryItem = {
          name: `Screenshot ${Date.now()}`,
          mimeType: mimetype,
          data: JSON.stringify(data)
        };
        this.binaryData.push(binaryItem);

        await this.persistBinaryDataToDatabase(binaryItem);

        this.socket.emit('binaryCallback', {
          data,
          mimetype,
          type: 'captureScreenshot'
        });
      }
    }
  
    const interpreter = new Interpreter(processedWorkflow, options);
    this.interpreter = interpreter;
  
    interpreter.on('flag', async (page, resume) => {
      if (this.activeId !== null && this.breakpoints[this.activeId]) {
        logger.log('debug', `breakpoint hit id: ${this.activeId}`);
        this.socket.emit('breakpointHit');
        this.interpretationIsPaused = true;
      }
  
      if (this.interpretationIsPaused) {
        this.interpretationResume = resume;
        logger.log('debug', `Paused inside of flag: ${page.url()}`);
        updatePageOnPause(page);
        this.socket.emit('log', '----- The interpretation has been paused -----', false);
      } else {
        resume();
      }
    });
  
    this.socket.emit('log', '----- Starting the interpretation -----', false);
  
    const status = await interpreter.run(page, params);
  
    this.socket.emit('log', `----- The interpretation finished with status: ${status} -----`, false);
  
    logger.log('debug', `Interpretation finished`);

    await this.flushPersistenceBuffer();

    this.interpreter = null;
    this.socket.emit('activePairId', -1);
    this.interpretationIsPaused = false;
    this.interpretationResume = null;
    this.socket.emit('finished');
  };

  /**
   * Stops the current process of the interpretation of the workflow.
   * @returns {Promise<void>}
   */
  public stopInterpretation = async () => {
    if (this.interpreter) {
      logger.log('info', 'Stopping the interpretation.');
      
      this.interpreter.abort();
      logger.log('info', 'maxun-core interpreter aborted - data collection stopped immediately');
      
      await this.interpreter.stop();
      this.socket.emit('log', '----- The interpretation has been stopped -----', false);
      await this.clearState();
    } else {
      logger.log('error', 'Cannot stop: No active interpretation.');
    }
  };

  public clearState = async (): Promise<void> => {
    if (this.persistenceBuffer.length > 0) {
      try {
        await this.flushPersistenceBuffer();
        logger.log('debug', 'Successfully flushed final persistence buffer during cleanup');
      } catch (error: any) {
        logger.log('error', `Failed to flush final persistence buffer: ${error.message}`);
      }
    }

    if (this.persistenceTimer) {
      clearTimeout(this.persistenceTimer);
      this.persistenceTimer = null;
    }

    if (this.persistenceRetryTimer) {
      clearTimeout(this.persistenceRetryTimer);
      this.persistenceRetryTimer = null;
    }

    if (this.interpreter) {
      try {
        if (!this.interpreter.getIsAborted()) {
          this.interpreter.abort();
        }
        await this.interpreter.stop();
        logger.log('debug', 'mx-cloud interpreter properly stopped during cleanup');

        if (typeof this.interpreter.cleanup === 'function') {
          await this.interpreter.cleanup();
          logger.log('debug', 'mx-cloud interpreter cleanup completed');
        }
      } catch (error: any) {
        logger.log('warn', `Error stopping mx-cloud interpreter during cleanup: ${error.message}`);
      }
    }

    this.removePausingListeners();

    this.debugMessages = [];
    this.interpretationIsPaused = false;
    this.activeId = null;
    this.interpreter = null;
    this.breakpoints = [];
    this.interpretationResume = null;
    this.currentActionType = null;
    this.currentActionName = null;
    this.serializableDataByType = {
      scrapeSchema: {},
      scrapeList: {},
      crawl: {},
      search: {},
    };
    this.binaryData = [];
    this.currentScrapeListIndex = 0;
    this.actionCounts = {};
    this.usedActionNames = new Set();
    this.currentRunId = null;
    this.persistenceBuffer = [];
    this.persistenceInProgress = false;
    this.persistenceRetryCount = 0;
    this.lastPersistedResultCount = {};
  }

  /**
   * Sets the current run ID for real-time persistence.
   * @param runId The run ID to set
   */
  public setRunId = (runId: string): void => {
    this.currentRunId = runId;
    logger.log('debug', `Set run ID for real-time persistence: ${runId}`);
  };

  /**
   * Generates a unique action name for data storage
   * @param actionType The type of action (scrapeList, scrapeSchema, etc.)
   * @param providedName Optional name provided by the action
   * @returns A unique action name
   */
  private getUniqueActionName = (actionType: string, providedName?: string | null): string => {
    if (providedName && providedName.trim() !== '' && !this.usedActionNames.has(providedName)) {
      this.usedActionNames.add(providedName);
      return providedName;
    }

    if (!this.actionCounts[actionType]) {
      this.actionCounts[actionType] = 0;
    }

    let uniqueName: string;
    let counter = this.actionCounts[actionType];

    do {
      counter++;
      if (actionType === 'scrapeList') {
        uniqueName = `List ${counter}`;
      } else if (actionType === 'scrapeSchema') {
        uniqueName = `Text ${counter}`;
      } else if (actionType === 'screenshot') {
        uniqueName = `Screenshot ${counter}`;
      } else {
        uniqueName = `${actionType} ${counter}`;
      }
    } while (this.usedActionNames.has(uniqueName));

    this.actionCounts[actionType] = counter;
    this.usedActionNames.add(uniqueName);
    return uniqueName;
  };

  /**
   * crawl/search deliver the full cumulative snapshot on every page so the in-memory cache and
   * socket broadcast can stay simple, but persisting that full snapshot on every single page
   * write would resend every prior page again and again (O(n^2) bytes over a run, and crawl
   * pages can carry full HTML). Slice off just the items that haven't been persisted yet for
   * this action, tracked via `lastPersistedResultCount` (reset per-run in clearState()).
   *
   * Exported as its own method (rather than inlined in the serializableCallback closure) so it
   * can be unit tested directly without needing to drive a full interpreter run.
   * @private
   */
  private computeCrawlSearchPersistDelta(
    typeKey: string,
    actionName: string,
    processedData: any
  ): { dataToPersist: any; skip: boolean } {
    if (typeKey !== "crawl" && typeKey !== "search") {
      return { dataToPersist: processedData, skip: false };
    }

    const countKey = `${typeKey}:${actionName}`;
    const isFirstPersistForAction = !(countKey in this.lastPersistedResultCount);
    const priorCount = this.lastPersistedResultCount[countKey] || 0;

    if (typeKey === "crawl") {
      const fullList: any[] = Array.isArray(processedData) ? processedData : [];
      const deltaList = fullList.slice(priorCount);
      this.lastPersistedResultCount[countKey] = fullList.length;
      // Skip only a redundant repeat call with nothing new — always persist the first call for
      // this action, even with an empty result set, so the DB still records that the action ran
      // (matching pre-existing behavior for a legitimately-empty crawl rather than silently
      // leaving serializableOutput untouched).
      return { dataToPersist: deltaList, skip: !isFirstPersistForAction && deltaList.length === 0 };
    }

    const fullResults: any[] = Array.isArray(processedData?.results) ? processedData.results : [];
    const deltaResults = fullResults.slice(priorCount);
    this.lastPersistedResultCount[countKey] = fullResults.length;
    const dataToPersist = { ...processedData, results: deltaResults };
    return { dataToPersist, skip: !isFirstPersistForAction && deltaResults.length === 0 };
  }

  /**
   * Merges a crawl delta (new pages only, from computeCrawlSearchPersistDelta) into the
   * existing persisted crawl output by appending rather than overwriting, so a page already
   * written to Postgres is never re-sent or dropped by a later write.
   * @private
   */
  private mergeCrawlDelta(current: Record<string, any>, deltaData: Record<string, any>): Record<string, any> {
    const merged = (current && typeof current === 'object') ? { ...current } : {};
    for (const [key, val] of Object.entries(deltaData || {})) {
      const existing = Array.isArray(merged[key]) ? merged[key] : [];
      const delta = Array.isArray(val) ? val : [];
      merged[key] = existing.concat(delta);
    }
    return merged;
  }

  /**
   * Same delta-append idea as mergeCrawlDelta, but the growing part is nested under `.results` -
   * append that while refreshing the surrounding metadata (query, provider, filters, mode,
   * searchedAt) to the latest values, and recompute resultsCount from the merged array rather
   * than trusting a stale cumulative count.
   * @private
   */
  private mergeSearchDelta(current: Record<string, any>, deltaData: Record<string, any>): Record<string, any> {
    const merged = (current && typeof current === 'object') ? { ...current } : {};
    for (const [key, val] of Object.entries(deltaData || {})) {
      const incoming = (val && typeof val === 'object') ? val as Record<string, any> : {};
      const existingEntry = (merged[key] && typeof merged[key] === 'object') ? merged[key] : {};
      const existingResults = Array.isArray(existingEntry.results) ? existingEntry.results : [];
      const incomingResults = Array.isArray(incoming.results) ? incoming.results : [];
      const mergedResults = existingResults.concat(incomingResults);
      merged[key] = {
        ...existingEntry,
        ...incoming,
        results: mergedResults,
        resultsCount: mergedResults.length,
      };
    }
    return merged;
  }

  /**
   * Persists extracted data to database with intelligent batching for performance
   * Falls back to immediate persistence for critical operations
   * @private
   */
  private persistDataToDatabase = async (actionType: string, data: any, listIndex?: number): Promise<void> => {
    if (!this.currentRunId) {
      logger.log('debug', 'No run ID available for persistence');
      return;
    }

    this.addToPersistenceBatch(actionType, data, listIndex, true);

    if (actionType === 'scrapeSchema' || actionType === 'crawl' || actionType === 'search' || this.persistenceBuffer.length >= this.BATCH_SIZE) {
      await this.flushPersistenceBuffer();
    } else {
      this.scheduleBatchFlush();
    }
  };

  /**
   * Persists binary data to database in real-time
   * @private
   */
  private persistBinaryDataToDatabase = async (binaryItem: { name: string; mimeType: string; data: string }): Promise<void> => {
    if (!this.currentRunId) {
      logger.log('debug', 'No run ID available for binary data persistence');
      return;
    }

    try {
      const run = await Run.findOne({ where: { runId: this.currentRunId } });
      if (!run) {
        logger.log('warn', `Run not found for binary data persistence: ${this.currentRunId}`);
        return;
      }

      const currentBinaryOutput =
        run.binaryOutput && typeof run.binaryOutput === 'object'
          ? JSON.parse(JSON.stringify(run.binaryOutput))
          : {};

      const baseName = binaryItem.name?.trim() || `Screenshot ${Object.keys(currentBinaryOutput).length + 1}`;

      let uniqueName = baseName;
      let counter = 1;
      while (currentBinaryOutput[uniqueName]) {
        uniqueName = `${baseName} (${counter++})`;
      }

      // Screenshots already uploaded to MinIO arrive here as public URLs —
      // store the plain string so the mid-run DB shape matches the final
      // uploaded shape.
      const isUploadedUrl = /^https?:\/\//.test(binaryItem.data);

      const updatedBinaryOutput = {
        ...currentBinaryOutput,
        [uniqueName]: isUploadedUrl ? binaryItem.data : binaryItem,
      };

      await run.update({
        binaryOutput: updatedBinaryOutput
      });

      logger.log('debug', `Persisted binary data for run ${this.currentRunId}: ${binaryItem.name} (${binaryItem.mimeType})`);
    } catch (error: any) {
      logger.log('error', `Failed to persist binary data in real-time for run ${this.currentRunId}: ${error.message}`);
    }
  };

  /**
   * Interprets the recording as a run.
   * @param workflow The workflow to interpret.
   * @param page The page instance used to interact with the browser.
   * @param settings The settings to use for the interpretation.
   */
  public InterpretRecording = async (
    workflow: WorkflowFile, 
    page: Page, 
    updatePageOnPause: (page: Page) => void,
    settings: InterpreterSettings
  ) => {
    const params = settings.params ? settings.params : null;
    delete settings.params;

    const processedWorkflow = processWorkflow(workflow);

    let mergedScrapeSchema = {};

    const options = {
      ...settings,
      requestGuard: checkRequestUrl,
      debugChannel: {
        activeId: (id: any) => {
          this.activeId = id;
          this.socket.emit('activePairId', id);
        },
        debugMessage: (msg: any) => {
          this.debugMessages.push(`[${new Date().toLocaleString()}] ` + msg);
          this.broadcastToNamespace('debugMessage', msg)
        },
        setActionType: (type: string) => {
          this.currentActionType = type;
        },
        incrementScrapeListIndex: () => {
          this.currentScrapeListIndex++;
        },
        setActionName: (name: string) => {
          this.currentActionName = name;
        },
        progressUpdate: (current: number, total: number, percentage: number) => {
          this.socket.nsp.emit('workflowProgress', {
            current,
            total,
            percentage
          });
        },
      },
      serializableCallback: async (data: any) => {
        try {
          if (!data || typeof data !== "object") return;

          let typeKey = this.currentActionType || "";

          if (this.currentActionType === "scrapeList") {
            typeKey = "scrapeList";
          } else if (this.currentActionType === "scrapeSchema") {
            typeKey = "scrapeSchema";
          } else if (this.currentActionType === "crawl") {
            typeKey = "crawl";
          } else if (this.currentActionType === "search") {
            typeKey = "search";
          }

          if (typeKey === "scrapeList" && data.scrapeList) {
            data = data.scrapeList;
          } else if (typeKey === "scrapeSchema" && data.scrapeSchema) {
            data = data.scrapeSchema;
          } else if (typeKey === "crawl" && data.crawl) {
            data = data.crawl;
          } else if (typeKey === "search" && data.search) {
            data = data.search;
          }

          let actionName = "";
          const captureGroup = typeKey === "scrapeList" || typeKey === "scrapeSchema"
            ? findCaptureGroup(typeKey, data, this.currentActionName || "")
            : undefined;
          if (captureGroup) {
            actionName = this.currentActionName || "";
            data = captureGroup;
          } else if (typeKey === "scrapeList" && data && typeof data === "object" && !Array.isArray(data)) {
            const keys = Object.keys(data);
            if (keys.length === 1) {
              actionName = keys[0];
              data = data[actionName];
            } else if (keys.length > 1) {
              actionName = keys[keys.length - 1];
              data = data[actionName];
            }
          } else if (typeKey === "crawl" && data && typeof data === "object" && !Array.isArray(data)) {
            const keys = Object.keys(data);
            if (keys.length === 1) {
              actionName = keys[0];
              data = data[actionName];
            } else if (keys.length > 1) {
              actionName = keys[keys.length - 1];
              data = data[actionName];
            }
          } else if (typeKey === "search" && data && typeof data === "object" && !Array.isArray(data)) {
            const keys = Object.keys(data);
            if (keys.length === 1) {
              actionName = keys[0];
              data = data[actionName];
            } else if (keys.length > 1) {
              actionName = keys[keys.length - 1];
              data = data[actionName];
            }
          }

          if (!actionName) {
            actionName = this.currentActionName || "";
            if (typeKey === "scrapeList" && !actionName) {
              actionName = this.getUniqueActionName(typeKey, "");
            } else if (typeKey === "crawl" && !actionName) {
              actionName = this.getUniqueActionName(typeKey, "Crawl Results");
            } else if (typeKey === "search" && !actionName) {
              actionName = this.getUniqueActionName(typeKey, "Search Results");
            }
          }

          let processedData;
          if (typeKey === "search") {
            processedData = data;
          } else {
            processedData = Array.isArray(data)
              ? data
              : (
                data?.List ??
                (data && typeof data === "object"
                  ? Object.values(data).flat?.() ?? data
                  : [])
              );
          }

          if (!this.serializableDataByType[typeKey]) {
            this.serializableDataByType[typeKey] = {};
          }

          this.serializableDataByType[typeKey][actionName] = processedData;

          const { dataToPersist, skip } = this.computeCrawlSearchPersistDelta(typeKey, actionName, processedData);

          if (!skip) {
            await this.persistDataToDatabase(typeKey, {
              [actionName]: dataToPersist,
            });
          }

          this.broadcastToNamespace("serializableCallback", {
            type: typeKey,
            name: actionName,
            data: processedData,
          });
        } catch (err: any) {
          logger.log('error', `serializableCallback handler failed: ${err.message}`);
        }
      },
      binaryCallback: async (payload: { name: string; data: Buffer; mimeType: string }) => {
        try {
          const { name, data, mimeType } = payload;

          const uniqueName = this.getUniqueActionName('screenshot', name);

          // Upload each screenshot to MinIO as soon as it is captured, so page
          // N's screenshot is stored before page N+1 is scraped and base64
          // blobs never accumulate in memory or in run.binaryOutput. On upload
          // failure the item keeps its base64 payload, which the end-of-run
          // bulk upload retries.
          const binaryOutputService = new BinaryOutputService('maxun-run-screenshots');
          const uploadedUrl = this.currentRunId
            ? await binaryOutputService.uploadBinaryOutputItem(this.currentRunId, uniqueName, data, mimeType)
            : null;

          const binaryItem = {
            name: uniqueName,
            mimeType,
            data: uploadedUrl ?? data.toString("base64")
          };

          this.binaryData.push(binaryItem);

          await this.persistBinaryDataToDatabase(binaryItem);

          this.broadcastToNamespace("binaryCallback", {
            name: uniqueName,
            data: binaryItem.data,
            mimeType
          });
        } catch (err: any) {
          logger.log("error", `binaryCallback handler failed: ${err.message}`);
        }
      }
    }

    const interpreter = new Interpreter(processedWorkflow, options);
    this.interpreter = interpreter;

    interpreter.on('flag', async (page, resume) => {
      if (this.activeId !== null && this.breakpoints[this.activeId]) {
        logger.log('debug', `breakpoint hit id: ${this.activeId}`);
        this.socket.emit('breakpointHit');
        this.interpretationIsPaused = true;
      }

      if (this.interpretationIsPaused) {
        this.interpretationResume = resume;
        logger.log('debug', `Paused inside of flag: ${page.url()}`);
        updatePageOnPause(page);
        this.socket.emit('log', '----- The interpretation has been paused -----', false);
      } else {
        resume();
      }
    });

    const status = await interpreter.run(page, params);

    await this.flushPersistenceBuffer();

    const result = {
      log: this.debugMessages,
      result: status,
      scrapeSchemaOutput: this.serializableDataByType.scrapeSchema,
      scrapeListOutput: this.serializableDataByType.scrapeList,
      binaryOutput: this.binaryData.reduce<Record<string, { data: string; mimeType: string }>>((acc, item) => {
        const key = item.name || `Screenshot ${Object.keys(acc).length + 1}`;
        acc[key] = { data: item.data, mimeType: item.mimeType };
        return acc;
      }, {})
    }

    logger.log('debug', `Interpretation finished`);
    return result;
  }

  /**
   * Returns true if an interpretation is currently running.
   * @returns {boolean}
   */
  public interpretationInProgress = () => {
    return this.interpreter !== null;
  };

  /**
   * Updates the socket used for communication with the client (frontend).
   * @param socket Socket.io socket instance enabling communication with the client (frontend) side.
   * @returns void
   */
  public updateSocket = (socket: Socket): void => {
    this.socket = socket;
    this.subscribeToPausing();
  };

  /**
   * Adds data to persistence buffer for batched processing
   * @private
   */
  private addToPersistenceBatch(actionType: string, data: any, listIndex?: number, creditValidated: boolean = false): void {
    this.persistenceBuffer.push({
      actionType,
      data,
      listIndex,
      timestamp: Date.now(),
      creditValidated
    });

    logger.log('debug', `Added ${actionType} to persistence buffer (${this.persistenceBuffer.length} items)`);
  }

  /**
   * Schedules a batched flush if not already scheduled
   * @private
   */
  private scheduleBatchFlush(): void {
    if (!this.persistenceTimer && !this.persistenceInProgress) {
      this.persistenceTimer = setTimeout(async () => {
        await this.flushPersistenceBuffer();
      }, this.BATCH_TIMEOUT);
    }
  }

  /**
   * Flushes persistence buffer to database in a single transaction
   * @public - Made public to allow external flush before socket emission
   */
  public async flushPersistenceBuffer(): Promise<void> {
    if (this.persistenceBuffer.length === 0 || this.persistenceInProgress || !this.currentRunId) {
      return;
    }

    if (this.persistenceTimer) {
      clearTimeout(this.persistenceTimer);
      this.persistenceTimer = null;
    }

    this.persistenceInProgress = true;
    const batchToProcess = [...this.persistenceBuffer];
    this.persistenceBuffer = [];

    try {
      const sequelize = require('../../storage/db').default;
      await sequelize.transaction(async (transaction: any) => {
        const run = await Run.findOne({
          where: { runId: this.currentRunId! },
          transaction
        });

        if (!run) {
          logger.log('warn', `Run not found for batched persistence: ${this.currentRunId}`);
          return;
        }

        const currentSerializableOutput = run.serializableOutput ?
          JSON.parse(JSON.stringify(run.serializableOutput)) :
          { scrapeSchema: {}, scrapeList: {}, crawl: {}, search: {} };
        
        if (Array.isArray(currentSerializableOutput.scrapeList)) {
          currentSerializableOutput.scrapeList = {};
        }
        if (Array.isArray(currentSerializableOutput.scrapeSchema)) {
          currentSerializableOutput.scrapeSchema = {};
        }
        if (!currentSerializableOutput.search) {
          currentSerializableOutput.search = {};
        }

        let hasUpdates = false;

        const mergeLists = (target: Record<string, any>, updates: Record<string, any>) => {
          for (const [key, val] of Object.entries(updates)) {
            const flattened = Array.isArray(val)
              ? val
              : (val?.List ?? (val && typeof val === 'object' ? Object.values(val).flat?.() ?? val : []));
            target[key] = flattened;
          }
        };

        for (const item of batchToProcess) {
          if (item.actionType === 'scrapeSchema') {
            if (!currentSerializableOutput.scrapeSchema || typeof currentSerializableOutput.scrapeSchema !== 'object') {
              currentSerializableOutput.scrapeSchema = {};
            }
            mergeLists(currentSerializableOutput.scrapeSchema, item.data);
            hasUpdates = true;
          } else if (item.actionType === 'scrapeList') {
            if (!currentSerializableOutput.scrapeList || typeof currentSerializableOutput.scrapeList !== 'object') {
              currentSerializableOutput.scrapeList = {};
            }
            mergeLists(currentSerializableOutput.scrapeList, item.data);
            hasUpdates = true;
          } else if (item.actionType === 'crawl') {
            // item.data holds only the NEW pages since the last persist (see
            // computeCrawlSearchPersistDelta) - append rather than overwrite, so a page already
            // written to Postgres is never re-sent or dropped by a later write.
            currentSerializableOutput.crawl = this.mergeCrawlDelta(currentSerializableOutput.crawl, item.data);
            hasUpdates = true;
          } else if (item.actionType === 'search') {
            currentSerializableOutput.search = this.mergeSearchDelta(currentSerializableOutput.search, item.data);
            hasUpdates = true;
          }
        }

        if (hasUpdates) {
          await run.update({
            serializableOutput: currentSerializableOutput
          }, { transaction });

          logger.log('debug', `Batched persistence: Updated run ${this.currentRunId} with ${batchToProcess.length} items`);
        }
      });

      this.persistenceRetryCount = 0;

    } catch (error: any) {
      logger.log('error', `Failed to flush persistence buffer for run ${this.currentRunId}: ${error.message}`);

      if (!this.persistenceRetryCount) {
        this.persistenceRetryCount = 0;
      }

      if (this.persistenceRetryCount < this.MAX_PERSISTENCE_RETRIES) {
        this.persistenceBuffer.unshift(...batchToProcess);
        this.persistenceRetryCount++;

        const backoffDelay = Math.min(5000 * Math.pow(2, this.persistenceRetryCount), 30000);

        if (this.persistenceRetryTimer) {
          clearTimeout(this.persistenceRetryTimer);
        }

        this.persistenceRetryTimer = setTimeout(async () => {
          this.persistenceRetryTimer = null;
          await this.flushPersistenceBuffer();
        }, backoffDelay);

        logger.log('warn', `Scheduling persistence retry ${this.persistenceRetryCount}/${this.MAX_PERSISTENCE_RETRIES} in ${backoffDelay}ms`);
      } else {
        logger.log('error', `Max persistence retries exceeded for run ${this.currentRunId}, dropping ${batchToProcess.length} items`);
        this.persistenceRetryCount = 0;

        // computeCrawlSearchPersistDelta advances the crawl/search cursor as soon as a delta is
        // computed, before this write is confirmed. Roll it back for whatever's being dropped
        // here so the next page's delta re-includes this data instead of the cursor treating it
        // as already persisted and permanently skipping it.
        for (const item of batchToProcess) {
          if (item.actionType !== 'crawl' && item.actionType !== 'search') continue;
          for (const [actionName, value] of Object.entries(item.data || {})) {
            const droppedCount = item.actionType === 'crawl'
              ? (Array.isArray(value) ? value.length : 0)
              : (Array.isArray((value as any)?.results) ? (value as any).results.length : 0);
            if (droppedCount > 0) {
              const countKey = `${item.actionType}:${actionName}`;
              this.lastPersistedResultCount[countKey] = Math.max(0, (this.lastPersistedResultCount[countKey] || 0) - droppedCount);
            }
          }
        }
      }
    } finally {
      this.persistenceInProgress = false;

      if (this.persistenceBuffer.length > 0 && !this.persistenceTimer) {
        this.scheduleBatchFlush();
      }
    }
  };
}
