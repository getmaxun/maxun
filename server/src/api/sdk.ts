/**
 * SDK API Routes
 * Separate API endpoints specifically for Maxun SDKs
 * All routes require API key authentication
 */

import { Router, Request, Response } from 'express';
import { llmFormatsReason, normalizeFormatEntries, readScrapeJson, resolveRobotJsonOptions, validateJsonOptions } from '../utils/json-format';
import { requireAPIKey } from "../middlewares/api";
import Robot from "../models/Robot";
import Run from "../models/Run";
import { v4 as uuid } from 'uuid';
import { WorkflowFile } from "maxun-core";
import logger from "../logger";
import { capture } from "../utils/analytics";
import { handleRunRecording, resolveRunJsonOverride } from "./record";
import { WorkflowEnricher } from "../sdk/workflowEnricher";
import { cancelScheduledWorkflow, scheduleWorkflow } from '../storage/schedule';
import { encrypt } from '../utils/auth';
import { computeNextRun, buildCronExpression, ScheduleValidationError } from "../utils/schedule";
import {
    DEFAULT_OUTPUT_FORMATS,
    parseOutputFormats,
    OutputFormats,
    SCRAPE_OUTPUT_FORMAT_OPTIONS,
} from '../constants/output-formats';
import sequelizeInstance from '../storage/db';
import { Op } from 'sequelize';
import { checkAiExtractInput } from '../sdk/aiExtract/target';
import { normalizeRobotUrl, normalizeAndValidateRobotUrl, normalizeWorkflowUrls, applyWorkflowLimits } from '../utils/robot-updates';
import { validateNavigationUrl } from '../utils/navigation-guard';
import { validateScrapeOptions, validateConfigScrapeOptions, validateWorkflowScrapeOptions, checkWorkflowPageWaitBudget, validationErrorBody } from '../utils/scrapeOptions';
import { validateCrawlOptions, validateWorkflowCrawlOptions, crawlConfigIdentity } from '../utils/crawl-options';
import { validateRequiredLlmConfig, formatsRequireLlm, readLlmConfig, toPromptLlmMeta } from '../utils/llm-config-validation';
import multer from 'multer';
import { MAX_FILE_SIZE_BYTES } from '../workflow-management/classes/DocumentInterpreter';
import { createDocumentRobotRecord } from '../utils/document/createDocumentRobotRecord';
import { createDocumentParseRobotRecord } from '../utils/document/createDocumentParseRobotRecord';
import { normalizeDocumentMimeType, PDF_MIME_TYPE } from '../utils/document/documentFile';
import { diffLines } from 'diff';
import {
    compareExtractRunWithPrevious,
    compareRunOutputsWithPrevious,
    findPreviousSuccessfulRun,
    serializeCapturedLists,
    serializeCapturedText,
} from '../utils/run-comparison';
import { withSnakeCaseCapturedKeys, withSnakeCaseKeys, withSnakeCaseOutput } from "../../../src/helpers/jsonKeys";

const router = Router();

interface AuthenticatedRequest extends Request {
    user?: any;
}

/**
 * Find an existing robot by name scoped to a user or team.
 */
const findExistingRobotByName = async (
    name: string,
    userId: number
): Promise<any | null> => {
    const trimmed = name.trim();
    return Robot.findOne({
        where: {
            userId,
            [Op.and]: sequelizeInstance.where(
                sequelizeInstance.fn('trim', sequelizeInstance.literal("recording_meta->>'name'")),
                trimmed
            ),
        } as any,
    });
};

/**
 * Normalize a URL for comparison (strip trailing slash, lowercase host).
 */
const normalizeUrl = (raw: string): string => {
    try {
        const u = new URL(raw);
        u.search = u.searchParams.toString();
        return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/$/, '')}${u.search}`;
    } catch {
        return raw.toLowerCase().trim();
    }
};





/**
 * Get the status of the authenticated user
 * GET /api/sdk/status
 */
router.get("/sdk/status", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        return res.status(200).json({
            email: user.email,
            plan: 'OSS',
            credits: 999999
        });
    } catch (error: any) {
        logger.error("Error getting status:", error);
        return res.status(500).json({
            error: "Failed to get status",
            message: error.message
        });
    }
});

const sortDeep = (val: any): any => {
    if (Array.isArray(val)) return val.map(sortDeep);
    if (val !== null && typeof val === 'object')
        return Object.fromEntries(
            Object.entries(val).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sortDeep(v)])
        );
    return val;
};

const stableStringify = (obj: any): string => JSON.stringify(sortDeep(obj));

/**
 * Create a new robot programmatically
 * POST /api/sdk/robots
 *
 * Scrape robots take `meta.scrapeOptions`; crawl and search robots take
 * `scrapeOptions` inside their crawl / search action config.
 *
 * Scrape options (all optional; omitted = default behaviour):
 *   onlyMainContent (boolean, default true), waitFor (ms, 0-60000),
 *   waitForSelector (CSS, <=500 chars), timeout (ms, 1000-120000, default 30000),
 *   includeTags / excludeTags (CSS selectors, max 50, each <=500 chars),
 *   headers (max 50, values <=4096 chars; Host, Content-Length, Cookie not allowed),
 *   cookies ([{ name, value, domain?, path? }], max 100; domain defaults to the target host),
 *   blockAds (boolean), mobile (boolean, scrape robots only: 390x844 viewport and mobile user agent).
 * Unknown option keys are rejected with 400 { error, field, allowedKeys }.
 */
router.post("/sdk/robots", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        const workflowFile: WorkflowFile = req.body;

        if (!workflowFile.meta || !workflowFile.workflow) {
            return res.status(400).json({
                error: "Invalid workflow structure. Expected { meta, workflow }"
            });
        }

        if (!workflowFile.meta.name) {
            return res.status(400).json({
                error: "Robot name is required in meta.name"
            });
        }

        const type = (workflowFile.meta as any).type || (workflowFile.meta as any).robotType || 'extract';

        let enrichedWorkflow: any[] = [];
        let extractedUrl: string | undefined;

        if (type === 'scrape') {
            enrichedWorkflow = [];
            extractedUrl = (workflowFile.meta as any).url;

            if (!extractedUrl) {
                return res.status(400).json({
                    error: "URL is required for scrape robots"
                });
            }

            try {
                extractedUrl = await normalizeAndValidateRobotUrl(extractedUrl);
            } catch (err) {
                return res.status(400).json({
                    error: `Invalid URL: ${err instanceof Error ? err.message : 'malformed URL'}`
                });
            }
        } else {
            const enrichResult = await WorkflowEnricher.enrichWorkflow(workflowFile.workflow, user.id);

            if (!enrichResult.success) {
                logger.error("[SDK] Error in Selector Validation:\n" + JSON.stringify(enrichResult.errors, null, 2))

                return res.status(400).json({
                    error: "Workflow validation failed",
                    details: enrichResult.errors
                });
            }

            enrichedWorkflow = normalizeWorkflowUrls(enrichResult.workflow!);
            extractedUrl = enrichResult.url ? normalizeRobotUrl(enrichResult.url) : undefined;
        }

        // Scrape options: meta.scrapeOptions on scrape robots, the crawl / search
        // config's scrapeOptions on crawl and search robots. Unknown keys -> 400.
        let scrapeOptions: any;
        if ((workflowFile.meta as any).scrapeOptions !== undefined) {
            if (type !== 'scrape') {
                return res.status(400).json({
                    error: "meta.scrapeOptions is only supported on scrape robots; crawl and search robots take scrapeOptions in their crawl / search config",
                    field: 'meta.scrapeOptions',
                });
            }
            const validated = validateScrapeOptions((workflowFile.meta as any).scrapeOptions, { unknownKeys: 'reject', field: 'meta.scrapeOptions' });
            if (!validated.ok) return res.status(400).json(validationErrorBody(validated));
            scrapeOptions = validated.value;
        }
        // Checked for every workflow (the helper only looks at crawl / search
        // actions), so a missing or different meta.type cannot skip it.
        {
            const validatedWorkflow = validateWorkflowScrapeOptions(enrichedWorkflow, { unknownKeys: 'reject' });
            if (!validatedWorkflow.ok) return res.status(400).json(validationErrorBody(validatedWorkflow));
            enrichedWorkflow = validatedWorkflow.value;
        }

        // json settings: meta.jsonOptions (scrape), or the crawl / search
        // config's jsonOptions; `{ type: "json", ... }` in meta.formats is an
        // alias. They are stored in recording_meta.jsonOptions.
        const configJsonOptions = (() => {
            for (const pair of enrichedWorkflow) {
                for (const action of (pair as any)?.what || []) {
                    if ((action?.action === 'crawl' || action?.action === 'search') && action.args?.[0]?.jsonOptions !== undefined) {
                        const { jsonOptions, ...config } = action.args[0];
                        action.args = [config, ...action.args.slice(1)];
                        return jsonOptions;
                    }
                }
            }
            return undefined;
        })();
        const metaJsonOptions = (workflowFile.meta as any).jsonOptions ?? (workflowFile as any).jsonOptions;
        if (metaJsonOptions !== undefined && configJsonOptions !== undefined) {
            return res.status(400).json({ error: 'Give jsonOptions either in meta.jsonOptions or in the crawl / search config, not both', field: 'meta.jsonOptions' });
        }
        const normalizedJsonInput = normalizeFormatEntries((workflowFile.meta as any).formats, metaJsonOptions ?? configJsonOptions, { formatsField: 'meta.formats', jsonField: 'meta.jsonOptions' });
        if (!normalizedJsonInput.ok) return res.status(400).json({ error: normalizedJsonInput.error, field: normalizedJsonInput.field });
        const rawFormats = normalizedJsonInput.value.formats;
        const compareRuns = (workflowFile.meta as any).compareRuns;
        if (compareRuns !== undefined && typeof compareRuns !== 'boolean') {
            return res.status(400).json({ error: 'meta.compareRuns must be a boolean' });
        }
        const { validFormats, invalidFormats } = parseOutputFormats(
            rawFormats,
            type === 'scrape' ? SCRAPE_OUTPUT_FORMAT_OPTIONS : undefined
        );

        if (invalidFormats.length > 0) {
            return res.status(400).json({
                error: `Invalid formats: ${invalidFormats.map(String).join(', ')}`
            });
        }

        let normalizedFormats: OutputFormats[] = validFormats;

        if (type === 'search') {
            const searchAction = enrichedWorkflow
                .flatMap((pair: any) => pair.what || [])
                .find((action: any) => action?.action === 'search');
            const searchMode = searchAction?.args?.[0]?.mode;

            if (searchMode === 'discover') {      
                normalizedFormats = validFormats.length > 0 ? validFormats : [];
            } else {     
                normalizedFormats = validFormats.length > 0 ? validFormats : [...DEFAULT_OUTPUT_FORMATS];
            }
        } else if (type === 'crawl' || type === 'scrape') {
            normalizedFormats = validFormats.length > 0 ? validFormats : [...DEFAULT_OUTPUT_FORMATS];
        }

        const validatedJsonOptions = validateJsonOptions(normalizedJsonInput.value.jsonOptions, normalizedFormats, { field: 'meta.jsonOptions', formatsField: 'meta.formats' });
        if (!validatedJsonOptions.ok) return res.status(400).json({ error: validatedJsonOptions.error, field: validatedJsonOptions.field });
        const jsonOptions = validatedJsonOptions.value;

        const robotId = uuid();
        const metaId = uuid();

        const existingRobot = await findExistingRobotByName(workflowFile.meta.name, user.id);
        if (existingRobot) {
            const meta = existingRobot.recording_meta;
            const sameType = meta.type === type;
            const sameUrl = normalizeUrl(meta.url || '') === normalizeUrl(extractedUrl || '');
            const sameFormats = type === 'scrape'
                ? JSON.stringify([...(meta.formats || [])].sort()) === JSON.stringify([...((rawFormats as any) || ['markdown'])].sort())
                : true;
            const sameJsonOptions = stableStringify((meta as any).jsonOptions ?? null) === stableStringify(jsonOptions ?? null);
            const sameMonitoring = Boolean(meta.compareRuns) === Boolean(compareRuns);
            const sameScrapeOptions = type === 'scrape'
                ? stableStringify((meta as any).scrapeOptions ?? null) === stableStringify(scrapeOptions ?? null)
                : true;

            if (sameType && sameUrl && sameFormats && sameMonitoring && sameScrapeOptions && sameJsonOptions) {
                return res.status(200).json({
                    data: existingRobot,
                    message: "Existing robot returned",
                    existing: true
                });
            }
            return res.status(409).json({
                error: `A robot named "${workflowFile.meta.name}" already exists with a different configuration. Please choose a different name.`
            });
        }
      
        const promptInstructionsForMeta = type === 'scrape'
            ? ((workflowFile.meta as any).promptInstructions || (workflowFile.meta as any).smartQueries || (workflowFile.meta as any).smart_queries) as string | undefined
            : undefined;

        const robotLlmConfig = readLlmConfig(workflowFile.meta);
        const needsLlmForSummary = formatsRequireLlm(normalizedFormats);
        const needsLlmForSmartQuery = Boolean(promptInstructionsForMeta);
        if (needsLlmForSummary || needsLlmForSmartQuery) {
            const reason = needsLlmForSummary && needsLlmForSmartQuery
                ? llmFormatsReason(normalizedFormats, 'Smart Query')
                : needsLlmForSummary
                    ? llmFormatsReason(normalizedFormats)
                    : 'Smart Query (promptInstructions)';

            const llmValidationError = validateRequiredLlmConfig(robotLlmConfig, reason);
            if (llmValidationError) {
                return res.status(400).json(llmValidationError);
            }
        }

        const robotMeta: any = {
            name: workflowFile.meta.name,
            id: metaId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            pairs: enrichedWorkflow.length,
            params: [],
            type,
            url: extractedUrl,
            formats: normalizedFormats,
            ...(jsonOptions ? { jsonOptions } : {}),
            ...(scrapeOptions ? { scrapeOptions } : {}),
            ...(compareRuns !== undefined ? { compareRuns } : {}),
            isLLM: (workflowFile.meta as any).isLLM,
            ...(promptInstructionsForMeta ? { promptInstructions: promptInstructionsForMeta } : {}),
            ...toPromptLlmMeta(robotLlmConfig, encrypt),
        };

        const robot = await Robot.create({
            id: robotId,
            userId: user.id,
            recording_meta: robotMeta,
            recording: {
                workflow: normalizeWorkflowUrls(enrichedWorkflow)
            }
        });

        const eventName = robotMeta.isLLM
            ? "maxun-oss-llm-robot-created"
            : "maxun-oss-robot-created";
        const telemetryData: any = {
            robot_meta: robot.recording_meta,
            recording: robot.recording,
        };
        if (robotMeta.isLLM && (workflowFile.meta as any).prompt) {
            telemetryData.prompt = (workflowFile.meta as any).prompt;
        }
        capture(eventName, telemetryData);

        return res.status(201).json({
            data: robot,
            message: "Robot created successfully"
        });

    } catch (error: any) {
        logger.error("[SDK] Error creating robot:", error);
        return res.status(500).json({
            error: "Failed to create robot",
            message: error.message
        });
    }
});

/**
 * List all robots for the authenticated user
 * GET /api/sdk/robots
 */
router.get("/sdk/robots", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robots = await Robot.findAll();

        return res.status(200).json({
            data: robots
        });
    } catch (error: any) {
        logger.error("[SDK] Error listing robots:", error);
        return res.status(500).json({
            error: "Failed to list robots",
            message: error.message
        });
    }
});

/**
 * Get a specific robot by ID
 * GET /api/sdk/robots/:id
 */
router.get("/sdk/robots/:id", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;

        const robot = await Robot.findOne({
            where: {
                'recording_meta.id': robotId
            }
        });

        if (!robot) {
            return res.status(404).json({
                error: "Robot not found"
            });
        }

        return res.status(200).json({
            data: robot
        });
    } catch (error: any) {
        logger.error("[SDK] Error getting robot:", error);
        return res.status(500).json({
            error: "Failed to get robot",
            message: error.message
        });
    }
});

/**
 * Update a robot
 * PUT /api/sdk/robots/:id
 *
 * `meta.scrapeOptions` (scrape robots only) replaces the stored options; null
 * or {} clears them. Crawl / search options are updated through `workflow`.
 * Unknown option keys are rejected with 400.
 */
router.put("/sdk/robots/:id", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;
        const updates = req.body;

        const robot = await Robot.findOne({
            where: {
                'recording_meta.id': robotId
            }
        });

        if (!robot) {
            return res.status(404).json({
                error: "Robot not found"
            });
        }

        const updateData: any = {};

        /**
         * A single working copy of the workflow. A request may replace the
         * workflow wholesale, patch individual values such as `limits`, or do
         * both, so every block below edits this one array, and it is written
         * back to `updateData` once at the end.
         */
        let workflow: any[];
        try {
            workflow = updates.workflow
                ? normalizeWorkflowUrls(updates.workflow)
                : JSON.parse(JSON.stringify(robot.recording?.workflow || []));
        } catch {
            return res.status(400).json({ error: "Invalid URL in workflow" });
        }

        if (updates.workflow) {
            // The wait budget is checked once the limit patches below are applied.
            const validatedWorkflow = validateWorkflowScrapeOptions(workflow, { unknownKeys: 'reject', skipWaitBudget: true });
            if (!validatedWorkflow.ok) return res.status(400).json(validationErrorBody(validatedWorkflow));
            workflow = validatedWorkflow.value;
        }

        let workflowTouched = Boolean(updates.workflow);

        if (updates.meta) {
            if (updates.meta.compareRuns !== undefined && typeof updates.meta.compareRuns !== 'boolean') {
                return res.status(400).json({ error: 'meta.compareRuns must be a boolean' });
            }
            let normalizedMetaUrl: string | undefined;
            if (updates.meta.url) {
                try {
                    normalizedMetaUrl = await normalizeAndValidateRobotUrl(updates.meta.url);
                } catch (err) {
                    return res.status(400).json({
                        error: `Invalid URL: ${err instanceof Error ? err.message : 'malformed URL'}`
                    });
                }
            }

            if (normalizedMetaUrl) {
                workflow.forEach((pair: any) => {
                    let stepUpdate = false;
                    pair.what?.forEach((action: any) => {
                        if (action.action === 'goto' && action.args?.length) {
                            action.args[0] = normalizedMetaUrl;
                            stepUpdate = true;
                        } else if ((action.action === 'scrape' || action.action === 'crawl') && action.args?.[0] && typeof action.args[0] === 'object') {
                            action.args[0].url = normalizedMetaUrl;
                            stepUpdate = true;
                        }
                    });

                    if (stepUpdate && pair.where?.url && pair.where.url !== 'about:blank') {
                        pair.where.url = normalizedMetaUrl;
                    }
                });
                workflowTouched = true;
            }

            // meta.scrapeOptions (scrape robots only); null or {} clears it.
            let metaScrapeOptions: { scrapeOptions?: any } = {};
            if (updates.meta.scrapeOptions !== undefined) {
                if (robot.recording_meta?.type !== 'scrape') {
                    return res.status(400).json({
                        error: "meta.scrapeOptions is only supported on scrape robots; crawl and search robots take scrapeOptions in their crawl / search config",
                        field: 'meta.scrapeOptions',
                    });
                }
                const validated = validateScrapeOptions(updates.meta.scrapeOptions, { unknownKeys: 'reject', field: 'meta.scrapeOptions' });
                if (!validated.ok) return res.status(400).json(validationErrorBody(validated));
                metaScrapeOptions = { scrapeOptions: validated.value };
            }

            // meta.jsonOptions (object, or null to clear) and/or meta.formats;
            // `{ type: "json", ... }` in meta.formats is an alias. Settings are
            // kept while the formats include "json" and dropped otherwise.
            let metaJson: { formats?: unknown; jsonOptions?: any } = {};
            const touchesJson = updates.meta.jsonOptions !== undefined || updates.meta.formats !== undefined;
            if (touchesJson) {
                const robotType = robot.recording_meta?.type;
                if (updates.meta.jsonOptions !== undefined && updates.meta.jsonOptions !== null && robotType !== 'scrape' && robotType !== 'crawl' && robotType !== 'search') {
                    return res.status(400).json({ error: 'meta.jsonOptions is only supported on scrape, crawl and search robots', field: 'meta.jsonOptions' });
                }
                const normalizedJsonInput = normalizeFormatEntries(updates.meta.formats, updates.meta.jsonOptions, { formatsField: 'meta.formats', jsonField: 'meta.jsonOptions' });
                if (!normalizedJsonInput.ok) return res.status(400).json({ error: normalizedJsonInput.error, field: normalizedJsonInput.field });
                const nextFormats = normalizedJsonInput.value.formats !== undefined
                    ? normalizedJsonInput.value.formats
                    : robot.recording_meta?.formats;
                if (normalizedJsonInput.value.formats !== undefined) {
                    const { invalidFormats } = parseOutputFormats(nextFormats);
                    if (invalidFormats.length > 0) {
                        return res.status(400).json({ error: `Invalid formats: ${invalidFormats.map(String).join(', ')}` });
                    }
                }
                const clearing = updates.meta.jsonOptions === null;
                const resolved = resolveRobotJsonOptions(
                    nextFormats as unknown[],
                    clearing ? undefined : normalizedJsonInput.value.jsonOptions,
                    clearing ? undefined : (robot.recording_meta as any)?.jsonOptions,
                    { field: 'meta.jsonOptions', formatsField: 'meta.formats' }
                );
                if (!resolved.ok) return res.status(400).json({ error: resolved.error, field: resolved.field });
                if (resolved.value && formatsRequireLlm(nextFormats)) {
                    const llmError = validateRequiredLlmConfig(readLlmConfig({ ...robot.recording_meta, ...updates.meta }), llmFormatsReason(nextFormats));
                    if (llmError) return res.status(400).json(llmError);
                }
                metaJson = {
                    ...(normalizedJsonInput.value.formats !== undefined ? { formats: nextFormats } : {}),
                    jsonOptions: resolved.value,
                };
            }

            updateData.recording_meta = {
                ...robot.recording_meta,
                ...updates.meta,
                ...metaScrapeOptions,
                ...metaJson,
                ...(normalizedMetaUrl ? { url: normalizedMetaUrl } : {}),
                updatedAt: new Date().toISOString()
            };
            if (updateData.recording_meta.scrapeOptions === undefined) delete updateData.recording_meta.scrapeOptions;
            if (updateData.recording_meta.jsonOptions === undefined || updateData.recording_meta.jsonOptions === null) delete updateData.recording_meta.jsonOptions;
        }

        /**
         * Targeted limit updates, addressed by position in the workflow. Runs
         * after the workflow and meta blocks so the value the caller asked for
         * survives whatever those wrote. Anything not named here keeps the
         * value it already had.
         */
        if (Array.isArray(updates.limits) && updates.limits.length > 0) {
            try {
                applyWorkflowLimits(workflow, updates.limits);
                workflowTouched = true;
            } catch (error) {
                return res.status(400).json({
                    error: error instanceof Error ? error.message : 'Invalid limit update',
                });
            }
        }

        if (workflowTouched) {
            // On the final workflow, after the replacement and every limit patch.
            const crawlOptionsError = validateWorkflowCrawlOptions(workflow);
            if (crawlOptionsError) {
                return res.status(400).json({ error: crawlOptionsError });
            }
            if (updates.workflow || (Array.isArray(updates.limits) && updates.limits.length > 0)) {
                const waitBudget = checkWorkflowPageWaitBudget(workflow);
                if (!waitBudget.ok) return res.status(400).json(validationErrorBody(waitBudget));
            }
            updateData.recording = { ...robot.recording, workflow };
        }

        if (updates.google_sheet_email !== undefined) {
            updateData.google_sheet_email = updates.google_sheet_email;
        }
        if (updates.google_sheet_name !== undefined) {
            updateData.google_sheet_name = updates.google_sheet_name;
        }
        if (updates.airtable_base_id !== undefined) {
            updateData.airtable_base_id = updates.airtable_base_id;
        }
        if (updates.airtable_table_name !== undefined) {
            updateData.airtable_table_name = updates.airtable_table_name;
        }

        if (updates.schedule !== undefined) {
            if (updates.schedule === null) {
                try {
                    await cancelScheduledWorkflow(robotId);
                } catch (cancelError) {
                    logger.warn(`[SDK] Failed to cancel existing schedule for robot ${robotId}: ${cancelError}`);
                }
                updateData.schedule = null;
            } else {
                const {
                    runEvery,
                    runEveryUnit,
                    timezone,
                    startFrom = 'SUNDAY',
                    dayOfMonth = 1,
                    atTimeStart = '00:00',
                    atTimeEnd = '23:59'
                } = updates.schedule;

                if (!runEvery || !runEveryUnit || !timezone) {
                    return res.status(400).json({
                        error: "Missing required schedule parameters: runEvery, runEveryUnit, timezone"
                    });
                }

                // Validate inputs and build the cron expression (shared with the other schedule routes).
                let cronExpression: string;
                let normalizedRunEvery: number;
                try {
                    ({ cronExpression, runEvery: normalizedRunEvery } = buildCronExpression({
                        runEvery, runEveryUnit, startFrom, atTimeStart, atTimeEnd, timezone, dayOfMonth,
                    }));
                } catch (validationError) {
                    if (validationError instanceof ScheduleValidationError) {
                        return res.status(400).json({ error: validationError.message });
                    }
                    throw validationError;
                }

                try {
                    await cancelScheduledWorkflow(robotId);
                } catch (cancelError) {
                    logger.warn(`[SDK] Failed to cancel existing schedule for robot ${robotId}: ${cancelError}`);
                }

                try {
                    await scheduleWorkflow(robotId, req.user.id, cronExpression, timezone);
                } catch (scheduleError: any) {
                    logger.error(`[SDK] Failed to schedule workflow for robot ${robotId}: ${scheduleError.message}`);
                    return res.status(500).json({
                        error: "Failed to schedule workflow",
                        message: scheduleError.message
                    });
                }

                const nextRunAt = computeNextRun(cronExpression, timezone);

                updateData.schedule = {
                    runEvery: normalizedRunEvery,
                    runEveryUnit,
                    timezone,
                    startFrom,
                    dayOfMonth,
                    atTimeStart,
                    atTimeEnd,
                    cronExpression,
                    lastRunAt: undefined,
                    nextRunAt: nextRunAt || undefined,
                };

                logger.info(`[SDK] Scheduled robot ${robotId} with cron: ${cronExpression} in timezone: ${timezone}`);
            }
        }

        if (updates.webhooks !== undefined) {
            updateData.webhooks = updates.webhooks;
        }

        if (updates.proxy_url !== undefined) {
            updateData.proxy_url = updates.proxy_url;
        }
        if (updates.proxy_username !== undefined) {
            updateData.proxy_username = updates.proxy_username;
        }
        if (updates.proxy_password !== undefined) {
            updateData.proxy_password = updates.proxy_password;
        }

        await robot.update(updateData);

        logger.info(`[SDK] Robot updated: ${robotId}`);

        return res.status(200).json({
            data: robot,
            message: "Robot updated successfully"
        });
    } catch (error: any) {
        logger.error("[SDK] Error updating robot:", error);
        return res.status(500).json({
            error: "Failed to update robot",
            message: error.message
        });
    }
});

/**
 * Delete a robot
 * DELETE /api/sdk/robots/:id
 */
router.delete("/sdk/robots/:id", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;

        const robot = await Robot.findOne({
            where: {
                'recording_meta.id': robotId
            }
        });

        if (!robot) {
            return res.status(404).json({
                error: "Robot not found"
            });
        }

        await Run.destroy({
            where: {
                robotMetaId: robot.recording_meta.id
            }
        });

        await robot.destroy();

        logger.info(`[SDK] Robot deleted: ${robotId}`);

        const deleteEventName = robot.recording_meta.isLLM
            ? "maxun-oss-llm-robot-deleted"
            : "maxun-oss-robot-deleted";
        capture(deleteEventName, {
            robotId: robotId,
            user_id: req.user?.id,
            deleted_at: new Date().toISOString(),
        }
        )

        return res.status(200).json({
            message: "Robot deleted successfully"
        });
    } catch (error: any) {
        logger.error("[SDK] Error deleting robot:", error);
        return res.status(500).json({
            error: "Failed to delete robot",
            message: error.message
        });
    }
});

/**
 * Execute a robot
 * POST /api/sdk/robots/:id/execute
 */
router.post("/sdk/robots/:id/execute", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        const robotId = req.params.id;

        logger.info(`[SDK] Starting execution for robot ${robotId}`);

        const sourceHeader = req.headers['x-run-source'];
        const runSource = sourceHeader === 'cli' || sourceHeader === 'mcp' ? sourceHeader : 'sdk';
        const promptInstructions = req.body?.promptInstructions;
        const runJson = await resolveRunJsonOverride(robotId, req.body?.formats, req.body?.jsonOptions);
        if (!runJson.ok) {
            return res.status(400).json({ error: runJson.error });
        }
        const requestedFormats = runJson.formats;

        const runId = await handleRunRecording(robotId, user.id.toString(), runSource, requestedFormats, promptInstructions, runJson.jsonOptions);
        if (!runId) {
            throw new Error('Failed to start robot execution');
        }

        // `wait: false` returns as soon as the run is queued; poll the run for its output.
        if (req.body?.wait === false) {
            return res.status(202).json({
                data: { runId, status: 'running' }
            });
        }

        const run = await waitForRunCompletion(runId);

        let listData: any[] = [];
        if (run.serializableOutput?.scrapeList) {
            const scrapeList: any = run.serializableOutput.scrapeList;

            if (scrapeList.scrapeList && Array.isArray(scrapeList.scrapeList)) {
                listData = scrapeList.scrapeList;
            }
            else if (Array.isArray(scrapeList)) {
                listData = scrapeList;
            }
            else if (typeof scrapeList === 'object') {
                const listValues = Object.values(scrapeList);
                if (listValues.length > 0 && Array.isArray(listValues[0])) {
                    listData = listValues[0] as any[];
                }
            }
        }

        let crawlData: any[] = [];
        if (run.serializableOutput?.crawl) {
            const crawl: any = run.serializableOutput.crawl;

            if (Array.isArray(crawl)) {
                crawlData = crawl;
            }
            else if (typeof crawl === 'object') {
                const crawlValues = Object.values(crawl);
                if (crawlValues.length > 0 && Array.isArray(crawlValues[0])) {
                    crawlData = crawlValues[0] as any[];
                }
            }
        }

        let searchData: any = {};
        if (run.serializableOutput?.search) {
            searchData = run.serializableOutput.search;
        }

        let text: string | undefined = undefined;
        if (run.serializableOutput?.text && Array.isArray(run.serializableOutput.text)) {
            text = run.serializableOutput.text[0]?.content || undefined;
        }

        const scrapeOutput = run.serializableOutput?.scrape as Record<string, any> | undefined;
        if (!text && scrapeOutput?.text && Array.isArray(scrapeOutput.text)) {
            text = scrapeOutput.text[0]?.content || undefined;
        }

        let markdown: string | undefined = undefined;
        let html: string | undefined = undefined;
        let rawHtml: string | undefined = undefined;
        let summary: string | undefined = undefined;

        if (run.serializableOutput?.markdown && Array.isArray(run.serializableOutput.markdown)) {
            markdown = run.serializableOutput.markdown[0]?.content || undefined;
        }
        if (!markdown && scrapeOutput?.markdown && Array.isArray(scrapeOutput.markdown)) {
            markdown = scrapeOutput.markdown[0]?.content || undefined;
        }
        if (run.serializableOutput?.html && Array.isArray(run.serializableOutput.html)) {
            html = run.serializableOutput.html[0]?.content || undefined;
        }
        if (!html && scrapeOutput?.html && Array.isArray(scrapeOutput.html)) {
            html = scrapeOutput.html[0]?.content || undefined;
        }
        if (run.serializableOutput?.rawHtml && Array.isArray(run.serializableOutput.rawHtml)) {
            rawHtml = run.serializableOutput.rawHtml[0]?.content || undefined;
        }
        if (!rawHtml && scrapeOutput?.rawHtml && Array.isArray(scrapeOutput.rawHtml)) {
            rawHtml = scrapeOutput.rawHtml[0]?.content || undefined;
        }
        if (run.serializableOutput?.summary && Array.isArray(run.serializableOutput.summary)) {
            summary = run.serializableOutput.summary[0]?.content || undefined;
        }
        if (!summary && scrapeOutput?.summary && Array.isArray(scrapeOutput.summary)) {
            summary = scrapeOutput.summary[0]?.content || undefined;
        }

        const jsonOutput = readScrapeJson(run.serializableOutput) || readScrapeJson(scrapeOutput);

        const promptResultRaw = run.serializableOutput?.promptResult;
        const promptResult = Array.isArray(promptResultRaw) && promptResultRaw.length > 0
            ? (promptResultRaw[0]?.content || null)
            : null;

        return res.status(200).json({
            data: {
                runId: run.runId,
                status: run.status,
                hasChanges: !!run.hasChanges,
                changedFormats: (run.serializableOutput as any)?._comparison?.changedFormats || [],
                data: {
                    textData: withSnakeCaseCapturedKeys(run.serializableOutput?.scrapeSchema || {}),
                    listData: withSnakeCaseKeys(listData),
                    crawlData: crawlData,
                    searchData: searchData,
                    text: text,
                    markdown: markdown,
                    html: html,
                    ...(rawHtml ? { rawHtml } : {}),
                    summary: summary,
                    ...(jsonOutput ? { json: jsonOutput.json, warning: jsonOutput.warning } : {}),
                    promptResult: promptResult
                },
                screenshots: Object.values(run.binaryOutput || {})
            }
        });
    } catch (error: any) {
        logger.error("[SDK] Error executing robot:", error);
        return res.status(500).json({
            error: "Failed to execute robot",
            message: error.message
        });
    }
});

/**
 * Wait for run completion
 */
async function waitForRunCompletion(runId: string, interval: number = 2000) {
    const MAX_WAIT_TIME = 180 * 60 * 1000;
    const startTime = Date.now();

    while (true) {
        if (Date.now() - startTime > MAX_WAIT_TIME) {
            throw new Error('Run completion timeout after 3 hours');
        }

        const run = await Run.findOne({ where: { runId } });
        if (!run) throw new Error('Run not found');

        if (run.status === 'success') {
            return run.toJSON();
        } else if (run.status === 'failed') {
            throw new Error('Run failed');
        } else if (run.status === 'aborted') {
            throw new Error('Run was aborted');
        }

        await new Promise(resolve => setTimeout(resolve, interval));
    }
}

/**
 * Get all runs for a robot
 * GET /api/sdk/robots/:id/runs
 */
router.get("/sdk/robots/:id/runs", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;

        const robot = await Robot.findOne({
            where: {
                'recording_meta.id': robotId
            }
        });

        if (!robot) {
            return res.status(404).json({
                error: "Robot not found"
            });
        }

        const runs = await Run.findAll({
            where: {
                robotMetaId: robot.recording_meta.id
            },
            order: [['startedAt', 'DESC']]
        });

        return res.status(200).json({
            data: runs.map((run: any) => ({ ...run, serializableOutput: withSnakeCaseOutput(run.serializableOutput) }))
        });
    } catch (error: any) {
        logger.error("[SDK] Error getting runs:", error);
        return res.status(500).json({
            error: "Failed to get runs",
            message: error.message
        });
    }
});

/**
 * Get a specific run
 * GET /api/sdk/robots/:id/runs/:runId
 */
router.get("/sdk/robots/:id/runs/:runId", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;
        const runId = req.params.runId;

        const robot = await Robot.findOne({
            where: {
                'recording_meta.id': robotId
            }
        });

        if (!robot) {
            return res.status(404).json({
                error: "Robot not found"
            });
        }

        const run = await Run.findOne({
            where: {
                runId: runId,
                robotMetaId: robot.recording_meta.id
            }
        });

        if (!run) {
            return res.status(404).json({
                error: "Run not found"
            });
        }

        const plainRun: any = run.toJSON();
        return res.status(200).json({
            data: { ...plainRun, serializableOutput: withSnakeCaseOutput(plainRun.serializableOutput) }
        });
    } catch (error: any) {
        logger.error("[SDK] Error getting run:", error);
        return res.status(500).json({
            error: "Failed to get run",
            message: error.message
        });
    }
});

/**
 * Get the stored monitoring diff for a run.
 * GET /api/sdk/robots/:id/runs/:runId/diff
 */
router.get("/sdk/robots/:id/runs/:runId/diff", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robot = await Robot.findOne({ where: { 'recording_meta.id': req.params.id } });
        if (!robot) return res.status(404).json({ error: "Robot not found" });

        const run = await Run.findOne({
            where: { runId: req.params.runId, robotMetaId: robot.recording_meta.id }
        });
        if (!run) return res.status(404).json({ error: "Run not found" });

        const previousRun = await findPreviousSuccessfulRun(run);
        if (!previousRun) {
            return res.status(200).json({
                data: { runId: run.runId, previousRunId: null, hasChanges: false, changedFormats: [], diffs: [] }
            });
        }

        let changedFormats = ((run.serializableOutput as any)?._comparison?.changedFormats || []) as string[];
        // Runs completed by older workers may have hasChanges persisted before
        // their comparison metadata. Recompute it so their diffs remain usable.
        if (run.hasChanges && changedFormats.length === 0) {
            const robotType = (robot.recording_meta as any).type || (robot.recording_meta as any).robotType;
            const comparison = robotType === 'extract'
                ? await compareExtractRunWithPrevious(run, run.serializableOutput || {})
                : await compareRunOutputsWithPrevious(run, run.serializableOutput || {});
            changedFormats = comparison.changedFormats;
            if (changedFormats.length > 0) {
                await run.update({
                    serializableOutput: {
                        ...(run.serializableOutput || {}),
                        _comparison: { changedFormats },
                    },
                });
            }
        }
        const requestedFormat = typeof req.query.format === 'string' ? req.query.format : undefined;
        const formats = requestedFormat ? changedFormats.filter((format) => format === requestedFormat) : changedFormats;
        const content = (output: Record<string, any>, format: string): string => {
            if (format === 'captured-text') return serializeCapturedText(output?.scrapeSchema);
            if (format === 'captured-list') return JSON.stringify(JSON.parse(serializeCapturedLists(output?.scrapeList)), null, 2);
            const value = output?.[format]?.[0]?.content;
            return typeof value === 'string' ? value : '';
        };

        const diffs = formats.map((format) => ({
            format,
            changes: diffLines(
                content(previousRun.serializableOutput || {}, format),
                content(run.serializableOutput || {}, format),
            ).map(({ value, added, removed }) => ({ value, added: Boolean(added), removed: Boolean(removed) })),
        }));

        return res.status(200).json({
            data: {
                runId: run.runId,
                previousRunId: previousRun.runId,
                hasChanges: Boolean(run.hasChanges),
                changedFormats,
                diffs,
            }
        });
    } catch (error: any) {
        logger.error("[SDK] Error getting run monitoring diff:", error);
        return res.status(500).json({ error: "Failed to get run monitoring diff", message: error.message });
    }
});

/**
 * Abort a running execution
 * POST /api/sdk/robots/:id/runs/:runId/abort
 */
router.post("/sdk/robots/:id/runs/:runId/abort", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;
        const runId = req.params.runId;

        const robot = await Robot.findOne({
            where: {
                'recording_meta.id': robotId
            }
        });

        if (!robot) {
            return res.status(404).json({
                error: "Robot not found"
            });
        }

        const run = await Run.findOne({
            where: {
                runId: runId,
                robotMetaId: robot.recording_meta.id
            }
        });

        if (!run) {
            return res.status(404).json({
                error: "Run not found"
            });
        }

        if (run.status !== 'running' && run.status !== 'queued') {
            return res.status(400).json({
                error: "Run is not in a state that can be aborted",
                currentStatus: run.status
            });
        }

        await run.update({ status: 'aborted' });

        logger.info(`[SDK] Run ${runId} marked for abortion`);

        return res.status(200).json({
            message: "Run abortion initiated",
            data: (() => {
                const plainRun: any = run.toJSON();
                return { ...plainRun, serializableOutput: withSnakeCaseOutput(plainRun.serializableOutput) };
            })()
        });
    } catch (error: any) {
        logger.error("[SDK] Error aborting run:", error);
        return res.status(500).json({
            error: "Failed to abort run",
            message: error.message
        });
    }
});

/**
 * Duplicate a robot with a new target URL
 * POST /api/sdk/robots/:id/duplicate
 */
router.post("/sdk/robots/:id/duplicate", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const robotId = req.params.id;
        const { targetUrl } = req.body;

        if (!targetUrl) {
            return res.status(400).json({
                error: "The \"targetUrl\" field is required."
            });
        }

        let normalizedTargetUrl: string;
        try {
            normalizedTargetUrl = await normalizeAndValidateRobotUrl(targetUrl);
            const parsed = new URL(normalizedTargetUrl);
            if (!['http:', 'https:'].includes(parsed.protocol)) {
                return res.status(400).json({
                    error: "The \"targetUrl\" must use http or https protocol."
                });
            }
        } catch (err) {
            return res.status(400).json({
                error:  `Invalid URL: ${err instanceof Error ? err.message : 'malformed URL'}`
            });
        }

        const originalRobot = await Robot.findOne({
            where: { 'recording_meta.id': robotId }
        });

        if (!originalRobot) {
            return res.status(404).json({
                error: `Robot with ID "${robotId}" not found.`
            });
        }

        const lastWord = normalizedTargetUrl.split('/').filter(Boolean).pop() || 'Unnamed';

        const steps: any[] = originalRobot.recording.workflow;
        const entryStep = steps.findLast((step: any) => step.where?.url === 'about:blank');
        const originalEntryUrl: string | null = entryStep?.what?.find(
            (action: any) => action.action === 'goto' && action.args?.length
        )?.args?.[0] ?? null;

        let gotoUpdated = false;
        let whereUpdateStopped = false;

        const workflow = [...steps].reverse().map((step: any) => {
            let updatedWhere = step.where;

            if (originalEntryUrl && step.where?.url !== 'about:blank' && !whereUpdateStopped) {
                if (step.where?.url === originalEntryUrl) {
                    updatedWhere = { ...step.where, url: normalizedTargetUrl };
                } else {
                    whereUpdateStopped = true;
                }
            }

            const updatedWhat = step.what.map((action: any) => {
                if (!gotoUpdated && action.action === 'goto' && action.args?.[0] === originalEntryUrl) {
                    gotoUpdated = true;
                    return { ...action, args: [normalizedTargetUrl, ...action.args.slice(1)] };
                }
                if ((action.action === 'scrape' || action.action === 'crawl') &&
                    action.args?.[0] && typeof action.args[0] === 'object' &&
                    action.args[0].url === originalEntryUrl) {
                    return { ...action, args: [{ ...action.args[0], url: normalizedTargetUrl }, ...action.args.slice(1)] };
                }
                return action;
            });

            return { ...step, where: updatedWhere, what: updatedWhat };
        }).reverse();

        const currentTimestamp = new Date().toISOString();

        const newRobot = await Robot.create({
            id: uuid(),
            userId: originalRobot.userId,
            recording_meta: {
                ...originalRobot.recording_meta,
                id: uuid(),
                name: `${originalRobot.recording_meta.name} (${lastWord})`,
                url: normalizedTargetUrl,
                createdAt: currentTimestamp,
                updatedAt: currentTimestamp,
            },
            recording: { ...originalRobot.recording, workflow },
            google_sheet_email: null,
            google_sheet_name: null,
            google_sheet_id: null,
            google_access_token: null,
            google_refresh_token: null,
            airtable_base_id: null,
            airtable_base_name: null,
            airtable_table_name: null,
            airtable_table_id: null,
            airtable_access_token: null,
            airtable_refresh_token: null,
            webhooks: null,
            schedule: null,
        });

        logger.info(`[SDK] Robot ${robotId} duplicated as ${newRobot.recording_meta.id}`);

        return res.status(201).json({
            data: newRobot,
            message: "Robot duplicated successfully"
        });
    } catch (error: any) {
        logger.error("[SDK] Error duplicating robot:", error);
        return res.status(500).json({
            error: "Failed to duplicate robot",
            message: error.message
        });
    }
});

/**
 * Create a crawl robot programmatically
 * POST /api/sdk/crawl
 *
 * `crawlConfig.scrapeOptions` applies to every crawled page.
 *
 * Scrape options (all optional; omitted = default behaviour):
 *   onlyMainContent (boolean, default true), waitFor (ms, 0-60000),
 *   waitForSelector (CSS, <=500 chars), timeout (ms, 1000-120000, default 30000),
 *   includeTags / excludeTags (CSS selectors, max 50, each <=500 chars),
 *   headers (max 50, values <=4096 chars; Host, Content-Length, Cookie not allowed),
 *   cookies ([{ name, value, domain?, path? }], max 100; domain defaults to the target host),
 *   blockAds (boolean).
 * Unknown option keys are rejected with 400 { error, field, allowedKeys }.
 */
router.post("/sdk/crawl", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        const { url, name, formats } = req.body;
        let crawlConfig = req.body.crawlConfig;
        const llmConfigInput = readLlmConfig(req.body);

        if (!url || !crawlConfig) {
            return res.status(400).json({
                error: "URL and crawl configuration are required"
            });
        }

        let normalizedUrl: string;
        try {
            normalizedUrl = await normalizeAndValidateRobotUrl(url);
        } catch (err) {
            return res.status(400).json({
                error: `Invalid URL: ${err instanceof Error ? err.message : 'malformed URL'}`
            });
        }

        if (typeof crawlConfig !== 'object') {
            return res.status(400).json({
                error: "crawlConfig must be an object"
            });
        }

        // json settings: crawlConfig.jsonOptions (or top-level jsonOptions),
        // stored in recording_meta.jsonOptions.
        const { jsonOptions: crawlJsonOptions, ...crawlConfigRest } = crawlConfig;
        crawlConfig = crawlConfigRest;
        if (crawlJsonOptions !== undefined && req.body.jsonOptions !== undefined) {
            return res.status(400).json({ error: 'Give jsonOptions either in crawlConfig.jsonOptions or top-level, not both', field: 'crawlConfig.jsonOptions' });
        }
        const normalizedJsonInput = normalizeFormatEntries(formats, crawlJsonOptions ?? req.body.jsonOptions, { jsonField: 'crawlConfig.jsonOptions' });
        if (!normalizedJsonInput.ok) return res.status(400).json({ error: normalizedJsonInput.error, field: normalizedJsonInput.field });

        const scrapeValidated = validateConfigScrapeOptions(crawlConfig, 'crawlConfig', { unknownKeys: 'reject' });
        if (!scrapeValidated.ok) return res.status(400).json(validationErrorBody(scrapeValidated));
        crawlConfig = scrapeValidated.value;

        const crawlOptions = validateCrawlOptions(crawlConfig, 'crawlConfig');
        if (!crawlOptions.ok) {
            return res.status(400).json({ error: crawlOptions.error });
        }
        const validatedCrawlConfig = crawlOptions.value;

        const { validFormats: requestedFormats, invalidFormats, wasProvided } = parseOutputFormats(normalizedJsonInput.value.formats);
        if (invalidFormats.length > 0) {
            return res.status(400).json({
                error: `Invalid formats: ${invalidFormats.map(String).join(', ')}`
            });
        }

        const crawlFormats: OutputFormats[] = requestedFormats.length > 0
            ? requestedFormats
            : [...DEFAULT_OUTPUT_FORMATS];

        const validatedJsonOptions = validateJsonOptions(normalizedJsonInput.value.jsonOptions, crawlFormats, { field: 'crawlConfig.jsonOptions' });
        if (!validatedJsonOptions.ok) return res.status(400).json({ error: validatedJsonOptions.error, field: validatedJsonOptions.field });
        const jsonOptions = validatedJsonOptions.value;

        if (formatsRequireLlm(crawlFormats)) {
            const llmValidationError = validateRequiredLlmConfig(
                llmConfigInput,
                llmFormatsReason(crawlFormats)
            );
            if (llmValidationError) {
                return res.status(400).json(llmValidationError);
            }
        }

        const robotName = name || `Crawl Robot - ${new URL(normalizedUrl).hostname}`;
        const robotId = uuid();
        const metaId = uuid();

        const existingRobot = await findExistingRobotByName(robotName, user.id);
        if (existingRobot) {
            const storedCrawlArgs = existingRobot.recording?.workflow?.[0]?.what?.[0]?.args?.[0] || {};
            // Normalize the stored config the same way as the request so equivalent
            // configs (e.g. a stored null/default option) still match.
            const normalizedStored = validateCrawlOptions(storedCrawlArgs, 'crawlConfig');
            const existingCrawlArgs = normalizedStored.ok ? normalizedStored.value : storedCrawlArgs;
            const sameType = existingRobot.recording_meta?.type === 'crawl';
            const sameUrl = normalizeUrl(existingRobot.recording_meta?.url || '') === normalizeUrl(normalizedUrl);
            // Options left at their default count as omitted (crawlConfigIdentity).
            const sameConfig = stableStringify(crawlConfigIdentity(existingCrawlArgs)) === stableStringify(crawlConfigIdentity(validatedCrawlConfig));
            const sameFormats = JSON.stringify([...(existingRobot.recording_meta?.formats || [])].sort()) === JSON.stringify([...crawlFormats].sort());
            const sameJsonOptions = stableStringify((existingRobot.recording_meta as any)?.jsonOptions ?? null) === stableStringify(jsonOptions ?? null);

            if (sameType && sameUrl && sameConfig && sameFormats && sameJsonOptions) {
                return res.status(200).json({
                    data: existingRobot,
                    message: "Existing robot returned",
                    existing: true
                });
            }
            return res.status(409).json({
                error: `A robot named "${robotName}" already exists with a different configuration. Please choose a different name.`
            });
        }

        const robot = await Robot.create({
            id: robotId,
            userId: user.id,
            recording_meta: {
                name: robotName,
                id: metaId,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                pairs: 1,
                params: [],
                type: 'crawl',
                url: normalizedUrl,
                formats: crawlFormats,
                ...(jsonOptions ? { jsonOptions } : {}),
                ...toPromptLlmMeta(llmConfigInput, encrypt),
            },
            recording: {
                workflow: [
                    {
                        where: { url: normalizedUrl },
                        what: [
                            {
                                action: 'crawl',
                                args: [validatedCrawlConfig],
                                name: 'Crawl'
                            }
                        ]
                    },
                    {
                        where: { url: 'about:blank' },
                        what: [
                            {
                                action: 'goto',
                                args: [normalizedUrl]
                            },
                            {
                                action: 'waitForLoadState',
                                args: ['networkidle']
                            }
                        ]
                    }
                ]
            }
        });

        logger.info(`[SDK] Crawl robot created: ${metaId} (db: ${robotId}) by user ${user.id}`);

        capture("maxun-oss-robot-created", {
            userId: user.id.toString(),
            robotId: metaId,
            robotName: robotName,
            url: normalizedUrl,
            robotType: 'crawl',
            crawlConfig: validatedCrawlConfig,
            source: 'sdk',
            robot_meta: robot.recording_meta,
            recording: robot.recording,
        });

        return res.status(201).json({
            data: robot,
            message: "Crawl robot created successfully"
        });

    } catch (error: any) {
        logger.error("[SDK] Error creating crawl robot:", error);
        return res.status(500).json({
            error: "Failed to create crawl robot",
            message: error.message
        });
    }
});

/**
 * Create a search robot programmatically
 * POST /api/sdk/search
 *
 * `searchConfig.scrapeOptions` applies to every result page in scrape mode.
 *
 * Scrape options (all optional; omitted = default behaviour):
 *   onlyMainContent (boolean, default true), waitFor (ms, 0-60000),
 *   waitForSelector (CSS, <=500 chars), timeout (ms, 1000-120000, default 30000),
 *   includeTags / excludeTags (CSS selectors, max 50, each <=500 chars),
 *   headers (max 50, values <=4096 chars; Host, Content-Length, Cookie not allowed),
 *   cookies ([{ name, value, domain?, path? }], max 100; domain defaults to the target host),
 *   blockAds (boolean).
 * Unknown option keys are rejected with 400 { error, field, allowedKeys }.
 */
router.post("/sdk/search", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        const { name, formats } = req.body;
        let searchConfig = req.body.searchConfig;
        const llmConfigInput = readLlmConfig(req.body);

        if (!searchConfig) {
            return res.status(400).json({
                error: "Search configuration is required"
            });
        }

        if (!searchConfig.query) {
            return res.status(400).json({
                error: "searchConfig must include a query"
            });
        }

        if (typeof searchConfig !== 'object') {
            return res.status(400).json({
                error: "searchConfig must be an object"
            });
        }

        if (searchConfig.mode && !['discover', 'scrape'].includes(searchConfig.mode)) {
            return res.status(400).json({
                error: "searchConfig.mode must be either 'discover' or 'scrape'"
            });
        }

        // json settings: searchConfig.jsonOptions (or top-level jsonOptions),
        // stored in recording_meta.jsonOptions. `{ type: "json", ... }` in
        // formats or searchConfig.outputFormats is an alias.
        const { jsonOptions: searchJsonOptions, ...searchConfigRest } = searchConfig;
        searchConfig = searchConfigRest;
        if (searchJsonOptions !== undefined && req.body.jsonOptions !== undefined) {
            return res.status(400).json({ error: 'Give jsonOptions either in searchConfig.jsonOptions or top-level, not both', field: 'searchConfig.jsonOptions' });
        }
        const normalizedOutputFormats = normalizeFormatEntries(searchConfig.outputFormats, searchJsonOptions ?? req.body.jsonOptions, { formatsField: 'searchConfig.outputFormats', jsonField: 'searchConfig.jsonOptions' });
        if (!normalizedOutputFormats.ok) return res.status(400).json({ error: normalizedOutputFormats.error, field: normalizedOutputFormats.field });
        if (searchConfig.outputFormats !== undefined) searchConfig.outputFormats = normalizedOutputFormats.value.formats;
        const normalizedJsonInput = normalizeFormatEntries(formats, normalizedOutputFormats.value.jsonOptions, { jsonField: 'searchConfig.jsonOptions' });
        if (!normalizedJsonInput.ok) return res.status(400).json({ error: normalizedJsonInput.error, field: normalizedJsonInput.field });

        // Before validation, so the wait budget sees the mode that will run.
        if (searchConfig.outputFormats && Array.isArray(searchConfig.outputFormats) && searchConfig.outputFormats.length > 0) {
            searchConfig.mode = 'scrape';
        }

        const validatedSearchConfig = validateConfigScrapeOptions(searchConfig, 'searchConfig', { unknownKeys: 'reject' });
        if (!validatedSearchConfig.ok) return res.status(400).json(validationErrorBody(validatedSearchConfig));
        searchConfig = validatedSearchConfig.value;

        const { validFormats: requestedFormats, invalidFormats, wasProvided } = parseOutputFormats(normalizedJsonInput.value.formats);
        if (invalidFormats.length > 0) {
            return res.status(400).json({
                error: `Invalid formats: ${invalidFormats.map(String).join(', ')}`
            });
        }

        const searchFormats: OutputFormats[] = searchConfig.mode === 'discover'
            ? (requestedFormats.length > 0 ? requestedFormats : [])
            : (requestedFormats.length > 0 ? requestedFormats : [...DEFAULT_OUTPUT_FORMATS]);

        searchConfig.provider = 'duckduckgo';

        const searchJsonFormats = [...searchFormats, ...(Array.isArray(searchConfig.outputFormats) ? searchConfig.outputFormats : [])];
        if (searchConfig.mode === 'discover' && searchJsonFormats.includes('json')) {
            return res.status(400).json({ error: 'The "json" format needs searchConfig.mode "scrape"', field: 'formats' });
        }
        const validatedJsonOptions = validateJsonOptions(normalizedJsonInput.value.jsonOptions, searchJsonFormats, { field: 'searchConfig.jsonOptions' });
        if (!validatedJsonOptions.ok) return res.status(400).json({ error: validatedJsonOptions.error, field: validatedJsonOptions.field });
        const jsonOptions = validatedJsonOptions.value;

        if (formatsRequireLlm(searchFormats) || formatsRequireLlm(searchConfig.outputFormats)) {
            const llmValidationError = validateRequiredLlmConfig(
                llmConfigInput,
                llmFormatsReason(searchJsonFormats)
            );
            if (llmValidationError) {
                return res.status(400).json(llmValidationError);
            }
        }

        const robotName = name || `Search Robot - ${searchConfig.query}`;
        const robotId = uuid();
        const metaId = uuid();

        const robot = await Robot.create({
            id: robotId,
            userId: user.id,
            recording_meta: {
                name: robotName,
                id: metaId,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                pairs: 1,
                params: [],
                type: 'search',
                formats: searchFormats,
                ...(jsonOptions ? { jsonOptions } : {}),
                ...toPromptLlmMeta(llmConfigInput, encrypt),
            },
            recording: {
                workflow: [
                    {
                        where: { url: 'about:blank' },
                        what: [
                            {
                                action: 'search',
                                args: [searchConfig],
                                name: 'Search'
                            }
                        ]
                    }
                ]
            }
        });

        logger.info(`[SDK] Search robot created: ${metaId} (db: ${robotId}) by user ${user.id}`);

        capture("maxun-oss-robot-created", {
            userId: user.id.toString(),
            robotId: metaId,
            robotName: robotName,
            robotType: 'search',
            searchQuery: searchConfig.query,
            searchProvider: searchConfig.provider || 'duckduckgo',
            searchLimit: searchConfig.limit || 10,
            source: 'sdk',
            robot_meta: robot.recording_meta,
            recording: robot.recording,
        });

        return res.status(201).json({
            data: robot,
            message: "Search robot created successfully"
        });

    } catch (error: any) {
        logger.error("[SDK] Error creating search robot:", error);
        return res.status(500).json({
            error: "Failed to create search robot",
            message: error.message
        });
    }
});

/**
 * AI Extract - generate a robot from a natural language prompt for one page
 * POST /api/sdk/extract/llm
 * Both url and prompt are required; the robot extracts from that page only.
 */
router.post("/sdk/extract/llm", requireAPIKey, async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user
        const { url, prompt, llmProvider, llmModel, llmApiKey, llmBaseUrl, robotName, compareRuns } = req.body;
        if (compareRuns !== undefined && typeof compareRuns !== 'boolean') {
            return res.status(400).json({ error: 'compareRuns must be a boolean' });
        }

        // The SDK has always accepted short prompts; only the URL requirement is new.
        const input = checkAiExtractInput(url, prompt, { requireDetailedPrompt: false });
        if (!input.ok) {
            return res.status(400).json({ error: input.error });
        }
        const urlCheck = await validateNavigationUrl(input.url);
        if (!urlCheck.safe) {
            return res.status(400).json({ error: `Invalid URL: ${urlCheck.reason}` });
        }
        const targetUrl = input.url;

        const llmValidationError = validateRequiredLlmConfig(
            readLlmConfig(req.body),
            'Creating an LLM extract robot'
        );
        if (llmValidationError) {
            return res.status(400).json(llmValidationError);
        }

        const llmConfig = {
            provider: llmProvider,
            model: llmModel,
            apiKey: llmApiKey,
            baseUrl: llmBaseUrl
        };

        const workflowResult = await WorkflowEnricher.generateWorkflowFromPrompt(targetUrl, input.prompt, user.id, llmConfig);

        // 400 as before, so existing SDK clients keep handling generation failures the same way.
        if (!workflowResult.success || !workflowResult.workflow) {
            return res.status(400).json({
                error: workflowResult.errors?.[0] || "Failed to generate workflow from prompt",
                details: workflowResult.errors
            });
        }

        const robotId = uuid();
        const metaId = uuid();

        const finalUrl = targetUrl;

        const finalRobotName = robotName || `LLM Extract: ${prompt.substring(0, 50)}`;

        const existingRobot = await findExistingRobotByName(finalRobotName, user.id);
        if (existingRobot) {
            const meta = existingRobot.recording_meta;
            const samePrompt = (meta.description || '') === prompt;
            const sameUrl = normalizeUrl(meta.url || '') === normalizeUrl(finalUrl);

            if (samePrompt && sameUrl && Boolean(meta.compareRuns) === Boolean(compareRuns)) {
                return res.status(200).json({
                    success: true,
                    data: {
                        robotId: meta.id,
                        name: meta.name,
                        description: meta.description,
                        url: meta.url,
                        workflow: existingRobot.recording?.workflow || []
                    },
                    existing: true
                });
            }
            return res.status(409).json({
                error: `A robot named "${finalRobotName}" already exists with a different configuration. Please choose a different name.`
            });
        }

        const robotMeta: any = {
            name: robotName || `LLM Extract: ${prompt.substring(0, 50)}`,
            id: metaId,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            pairs: normalizeWorkflowUrls(workflowResult.workflow).length,
            params: [],
            type: 'extract',
            url: finalUrl,
            ...(compareRuns !== undefined ? { compareRuns } : {}),
            isLLM: true,
            // Spec, sample rows and fields not found on the page.
            ...(workflowResult.aiExtract ? { aiExtract: workflowResult.aiExtract } : {}),
        };

        const robot = await Robot.create({
            id: robotId,
            userId: user.id,
            recording_meta: robotMeta,
            recording: {
                workflow: normalizeWorkflowUrls(workflowResult.workflow)
            },
        });

        logger.info(`[SDK] Persistent robot created: ${metaId} for LLM extraction`);

        // aiExtract holds rows scraped from the page; keep them out of telemetry.
        const { aiExtract: _aiExtract, ...telemetryMeta } = robot.recording_meta as any;
        capture("maxun-oss-llm-robot-created", {
            robot_meta: telemetryMeta,
            recording: robot.recording,
            prompt: prompt
        });

        return res.status(200).json({
            success: true,
            data: {
                robotId: metaId,
                name: robotMeta.name,
                description: prompt,
                url: finalUrl,
                workflow: workflowResult.workflow
            }
        });
    } catch (error: any) {
        logger.error("[SDK] Error in LLM extraction:", error);
        return res.status(500).json({
            error: "Failed to perform LLM extraction",
            message: error.message
        });
    }
});

/**
 * Uploads for the document endpoints
 */
const documentUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_SIZE_BYTES },
    fileFilter: (_req, file, cb) => {
        const allowedMimeTypes = [
            'application/pdf',
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'text/csv',
            'application/csv',
            'image/jpeg',
            'image/jpg',
            'image/png',
        ];
        if (allowedMimeTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only PDF, DOCX, XLSX, CSV, JPG, and PNG files are allowed'));
        }
    },
});

const DOC_PARSE_FORMATS: OutputFormats[] = ['markdown', 'html', 'links', 'summary'];

/**
 * Create a document extraction robot from an uploaded file
 * POST /api/sdk/robots/document
 */
router.post("/sdk/robots/document", requireAPIKey, documentUpload.single('file'), async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) return res.status(401).json({ error: 'Unauthorized' });

        const file = (req as any).file as Express.Multer.File | undefined;
        if (!file) return res.status(400).json({ error: 'A PDF, DOCX, XLSX, CSV, JPG, or PNG file is required' });

        const prompt: string = (req.body.prompt || '').trim();
        if (!prompt) return res.status(400).json({ error: 'prompt is required' });

        const llmConfigInput = readLlmConfig(req.body);
        const llmValidationError = validateRequiredLlmConfig(
            llmConfigInput,
            'Creating a document extract robot'
        );
        if (llmValidationError) {
            return res.status(400).json(llmValidationError);
        }

        const robotName = (typeof req.body.robotName === 'string' ? req.body.robotName.trim() : '')
            || `Document: ${prompt.substring(0, 50)}`;

        const existingRobot = await findExistingRobotByName(robotName, user.id);
        if (existingRobot) {
            return res.status(409).json({
                error: `A robot named "${robotName}" already exists. Please choose a different name.`
            });
        }

        const { robot, extractionSchema } = await createDocumentRobotRecord({
            documentBuffer: file.buffer,
            documentMimeType: normalizeDocumentMimeType(file.mimetype, file.originalname) || PDF_MIME_TYPE,
            originalFileName: file.originalname,
            prompt,
            robotName,
            llmProvider: llmConfigInput.provider as 'anthropic' | 'openai' | 'ollama' | undefined,
            llmModel: typeof llmConfigInput.model === 'string' ? llmConfigInput.model : undefined,
            llmApiKey: typeof llmConfigInput.apiKey === 'string' ? llmConfigInput.apiKey : undefined,
            llmBaseUrl: typeof llmConfigInput.baseUrl === 'string' ? llmConfigInput.baseUrl : undefined,
            userId: user.id,
        });

        logger.info(`[SDK] Document robot created: ${robot.recording_meta?.id}`);

        capture('maxun-oss-robot-created', {
            robot_meta: robot.recording_meta,
            robot_type: 'doc-extract',
        });

        return res.status(201).json({
            success: true,
            data: robot,
            extractionSchema,
        });
    } catch (error: any) {
        if (error.name === 'SequelizeUniqueConstraintError' || error.parent?.code === '23505') {
            return res.status(409).json({ error: 'A robot with this name already exists.' });
        }
        logger.error(`[SDK] Error creating document robot: ${error.message}`);
        return res.status(500).json({
            error: 'Failed to create document robot',
            message: error.message
        });
    }
});

/**
 * Create a document parse robot from an uploaded file
 * POST /api/sdk/robots/document-parse
 *
 * Parsing converts the document to markdown/html/links without an LLM, so no
 * model configuration is required.
 */
router.post("/sdk/robots/document-parse", requireAPIKey, documentUpload.single('file'), async (req: AuthenticatedRequest, res: Response) => {
    try {
        const user = req.user;
        if (!user) return res.status(401).json({ error: 'Unauthorized' });

        const file = (req as any).file as Express.Multer.File | undefined;
        if (!file) return res.status(400).json({ error: 'A PDF, DOCX, XLSX, CSV, JPG, or PNG file is required' });

        const rawFormats = req.body['outputFormats[]'] ?? req.body.outputFormats ?? req.body.formats;
        const requestedFormats: string[] = Array.isArray(rawFormats)
            ? rawFormats
            : (typeof rawFormats === 'string' ? [rawFormats] : []);

        const invalidFormats = requestedFormats.filter((f) => !DOC_PARSE_FORMATS.includes(f as OutputFormats));
        if (invalidFormats.length > 0) {
            return res.status(400).json({
                error: `Invalid formats: ${invalidFormats.join(', ')}. Document parse supports: ${DOC_PARSE_FORMATS.join(', ')}.`
            });
        }

        const outputFormats: OutputFormats[] = requestedFormats.length > 0
            ? (requestedFormats as OutputFormats[])
            : [...DOC_PARSE_FORMATS];

        const llmConfigInput = readLlmConfig(req.body);
        if (formatsRequireLlm(outputFormats)) {
            const llmValidationError = validateRequiredLlmConfig(
                llmConfigInput,
                'The "summary" output format'
            );
            if (llmValidationError) {
                return res.status(400).json(llmValidationError);
            }
        }

        const robotName = (typeof req.body.robotName === 'string' ? req.body.robotName.trim() : '')
            || `Doc Parse: ${file.originalname}`;

        const existingRobot = await findExistingRobotByName(robotName, user.id);
        if (existingRobot) {
            return res.status(409).json({
                error: `A robot named "${robotName}" already exists. Please choose a different name.`
            });
        }

        const { robot, parsedOutput } = await createDocumentParseRobotRecord({
            documentBuffer: file.buffer,
            documentMimeType: normalizeDocumentMimeType(file.mimetype, file.originalname) || PDF_MIME_TYPE,
            originalFileName: file.originalname,
            robotName,
            outputFormats,
            userId: user.id,
            llmProvider: llmConfigInput.provider as 'anthropic' | 'openai' | 'ollama' | undefined,
            llmModel: typeof llmConfigInput.model === 'string' ? llmConfigInput.model : undefined,
            llmApiKey: typeof llmConfigInput.apiKey === 'string' ? llmConfigInput.apiKey : undefined,
            llmBaseUrl: typeof llmConfigInput.baseUrl === 'string' ? llmConfigInput.baseUrl : undefined,
        });

        logger.info(`[SDK] Document parse robot created: ${robot.recording_meta?.id}`);

        capture('maxun-oss-robot-created', {
            robot_meta: robot.recording_meta,
            robot_type: 'doc-parse',
        });

        return res.status(201).json({
            success: true,
            data: robot,
        });
    } catch (error: any) {
        if (error.name === 'SequelizeUniqueConstraintError' || error.parent?.code === '23505') {
            return res.status(409).json({ error: 'A robot with this name already exists.' });
        }
        logger.error(`[SDK] Error creating document parse robot: ${error.message}`);
        return res.status(500).json({
            error: 'Failed to create document parse robot',
            message: error.message
        });
    }
});

export default router;
