import logger from '../logger';
import { parseMarkdown } from '../markdownify/markdown';
import { DEFAULT_OUTPUT_FORMATS } from '../constants/output-formats';
import { LLMConfig } from '../sdk/browserAgent';
import { ScrapeOptions } from './scrapeOptions';
import { JsonOptions, PageJsonJob, appendWarning } from './json-format';

interface CategorizedOutput {
  crawl: Record<string, any>;
  search: Record<string, any>;
}

interface ProcessRobotOutputParams {
  robotType: string | undefined;
  outputFormats?: string[];
  categorizedOutput: CategorizedOutput;
  initialBinaryOutput?: Record<string, any>;
  llmConfig?: LLMConfig;
  /**
   * The robot's page scrape options. Each result's own `onlyMainContent` (set
   * by the engine from the action that scraped it) steers its markdown
   * conversion; this is the fallback for results that do not carry one.
   */
  scrapeOptions?: ScrapeOptions;
  /** Settings of the `json` format for this run (run override or the robot's). */
  jsonOptions?: JsonOptions;
}

interface ProcessRobotOutputResult {
  categorizedOutput: CategorizedOutput;
  binaryOutput: Record<string, any>;
}

/**
 * Screenshots are captured by the interpreter during the scraping pass itself,
 * so no page is ever revisited here (see issue #1105).
 */
export async function processRobotOutputFormats(
  params: ProcessRobotOutputParams
): Promise<ProcessRobotOutputResult> {
  const {
    robotType,
    outputFormats,
    categorizedOutput,
    initialBinaryOutput,
    llmConfig,
    scrapeOptions,
    jsonOptions,
  } = params;
  // Results of several crawl / search actions are combined, each scraped with
  // its own action's setting; the engine records it on the result.
  const markdownOptionsFor = (result: any) => ({
    onlyMainContent: typeof result?.onlyMainContent === 'boolean' ? result.onlyMainContent : scrapeOptions?.onlyMainContent,
  });

  const binaryOutput: Record<string, any> = {
    ...(initialBinaryOutput || {}),
  };

  const effectiveFormats = Array.isArray(outputFormats)
    ? (outputFormats.length > 0
      ? outputFormats
      : robotType === 'crawl'
        ? DEFAULT_OUTPUT_FORMATS
        : outputFormats) 
    : DEFAULT_OUTPUT_FORMATS;

  if (robotType !== 'crawl' && robotType !== 'search') {
    return { categorizedOutput, binaryOutput };
  }

  // One job per run: a prompt-only run infers its schema once and reuses it
  // for every page.
  const jsonJob = effectiveFormats.includes('json') && jsonOptions
    ? new PageJsonJob(jsonOptions, llmConfig)
    : null;
  const addJson = async (row: any, markdownOptions: { onlyMainContent?: boolean }) => {
    if (!effectiveFormats.includes('json')) return;
    if (!jsonJob) {
      row.json = null;
      appendWarning(row, 'JSON extraction skipped: jsonOptions has no prompt or schema');
      return;
    }
    let pageText: string = typeof row.markdown === 'string' ? row.markdown : '';
    if (!pageText.trim() && row.html) {
      try {
        pageText = await parseMarkdown(row.html, row.metadata?.url, markdownOptions);
      } catch (e: any) {
        logger.log('warn', `Failed to convert page to markdown for JSON: ${e.message}`);
      }
    }
    if (!pageText.trim() && typeof row.text === 'string') pageText = row.text;
    const result = await jsonJob.extract({
      markdown: pageText,
      url: row.metadata?.url || row.url,
      title: row.metadata?.title || undefined,
    });
    row.json = result.json;
    appendWarning(row, result.warning);
  };

  if (robotType === 'crawl' && Array.isArray((categorizedOutput.crawl as any)?.['Crawl Results'])) {
    const crawlResults: any[] = (categorizedOutput.crawl as any)['Crawl Results'];
    const includeVisibleScreenshot = effectiveFormats.includes('screenshot-visible');
    const includeFullpageScreenshot = effectiveFormats.includes('screenshot-fullpage');

    for (let pageIndex = 0; pageIndex < crawlResults.length; pageIndex++) {
      const pageResult = crawlResults[pageIndex];
      const markdownOptions = markdownOptionsFor(pageResult);
      if (pageResult && typeof pageResult === 'object') delete pageResult.onlyMainContent;
      if (!pageResult.error) {
        let markdownConversionSucceeded = false;
        if (effectiveFormats.includes('markdown') && pageResult.html) {
          try {
            pageResult.markdown = await parseMarkdown(pageResult.html, pageResult.metadata?.url, markdownOptions);
            markdownConversionSucceeded = true;
          } catch (e: any) {
            logger.log('warn', `Failed to convert crawl page to markdown: ${e.message}`);
          }
        }

        if (effectiveFormats.includes('summary')) {
          const pageText = (pageResult.markdown || pageResult.text || '').substring(0, 40000);
          if (pageText.trim()) {
            try {
              const { summarizeMarkdown } = require('../utils/summarizer');
              pageResult.summary = await summarizeMarkdown(pageText, llmConfig);
            } catch (e: any) {
              logger.log('warn', `Failed to generate crawl page summary: ${e.message}`);
            }
          }
        }

        await addJson(pageResult, markdownOptions);

        if (!effectiveFormats.includes('html') && markdownConversionSucceeded) {
          delete pageResult.html;
        }
        if (!effectiveFormats.includes('text')) delete pageResult.text;
        if (!effectiveFormats.includes('links')) delete pageResult.links;

        if (!includeVisibleScreenshot) {
          delete pageResult.screenshotVisible;
        }

        if (!includeFullpageScreenshot) {
          delete pageResult.screenshotFullpage;
        }
      }
    }
  }

  if (robotType === 'search') {
    const searchResultGroup = (categorizedOutput.search as any)?.['Search Results'];
    if (searchResultGroup?.mode === 'scrape' && Array.isArray(searchResultGroup?.results)) {
      const includeVisibleScreenshot = effectiveFormats.includes('screenshot-visible');
      const includeFullpageScreenshot = effectiveFormats.includes('screenshot-fullpage');

      for (let resultIndex = 0; resultIndex < searchResultGroup.results.length; resultIndex++) {
        const result = searchResultGroup.results[resultIndex];
        const markdownOptions = markdownOptionsFor(result);
        if (result && typeof result === 'object') delete result.onlyMainContent;
        if (!result.error) {
          let markdownConversionSucceeded = false;
          if (effectiveFormats.includes('markdown') && result.html) {
            try {
              result.markdown = await parseMarkdown(result.html, result.metadata?.url, markdownOptions);
              markdownConversionSucceeded = true;
            } catch (e: any) {
              logger.log('warn', `Failed to convert search result to markdown: ${e.message}`);
            }
          }

          if (effectiveFormats.includes('summary')) {
            const pageText = (result.markdown || result.text || '').substring(0, 40000);
            if (pageText.trim()) {
              try {
                const { summarizeMarkdown } = require('../utils/summarizer');
                result.summary = await summarizeMarkdown(pageText, llmConfig);
              } catch (e: any) {
                logger.log('warn', `Failed to generate search result summary: ${e.message}`);
              }
            }
          }

          await addJson(result, markdownOptions);

          if (!effectiveFormats.includes('html') && markdownConversionSucceeded) {
            delete result.html;
          }
          if (!effectiveFormats.includes('text')) delete result.text;
          if (!effectiveFormats.includes('links')) delete result.links;

          if (!includeVisibleScreenshot) {
            delete result.screenshotVisible;
          }

          if (!includeFullpageScreenshot) {
            delete result.screenshotFullpage;
          }
        }
      }
    }
  }

  return { categorizedOutput, binaryOutput };
}
