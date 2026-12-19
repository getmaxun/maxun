/* eslint-disable no-await-in-loop, no-restricted-syntax */
import { Download, ElementHandle, Page, PageScreenshotOptions } from 'playwright-core';
import * as path from 'path';

import { EventEmitter } from 'events';
import {
  Where, What, PageState, Workflow, WorkflowFile,
  ParamType, SelectorArray, CustomFunctions,
} from './types/workflow';
import { HEAVY_RENDER_FORMATS, PageScrapeOptions } from './types/formats';
import { normalizeScrapeOptions, isAdHost } from './utils/scrapeOptions';
import { headerScopeFor, isInHeaderScope, routeWithScopedHeaders } from './utils/scopedHeaders';

import { operators, meta } from './types/logic';
import { arrayToObject } from './utils/utils';
import Concurrency, { clampPageConcurrency } from './utils/concurrency';
import {
  RobotRules, RobotsPolicy, emptyRobotRules, parseRobotsContent, isAllowedByRobotsRules,
  isAllowedByRobotsPolicy, robotsPolicyCrawlDelay, robotsPolicyFromResponse,
} from './utils/robots';
import { HostThrottle, UrlReservations, insertByDepth, withDeadline } from './utils/crawl';
import Preprocessor from './preprocessor';
import log, { Level } from './utils/logger';

/**
 * Extending the Window interface for custom scraping functions.
 */
declare global {
  interface Window {
    scrape: (selector: string | null) => Record<string, string>[];
    scrapeSchema: (
      schema: Record<string, { selector: string; tag: string; attribute: string }>
    ) => Record<string, any>;
    scrapeList: (config: { listSelector: string; fields: any; limit?: number; pagination: any }) => Record<string, any>[];
    scrapeListAuto: (listSelector: string) => { selector: string; innerText: string }[];
    scrollDown: (pages?: number) => void;
    scrollUp: (pages?: number) => void;
  }
}


/**
 * Defines optional interpreter options (passed in constructor)
 */
interface InterpreterOptions {
  mode?: string;
  maxRepeats: number;
  maxConcurrency: number;
  serializableCallback: (output: any) => (void | Promise<void>);
  binaryCallback: (output: any, mimeType: string) => (void | Promise<void>);
  debug: boolean;
  type?: 'extract' | 'scrape' | 'crawl' | 'search' | 'doc-extract' | 'doc-parse';
  /**
   * This outputs the user's preference for screenshooting a website
   * This let's the crawl/search capture the screenshot during the first pass instead
   * of having to go and revisit every page afterwards (#1105). This reduces our 2N scan time.
   */
  formats?: string[];
  /**
   * Destination check for requests the engine fetches itself instead of the
   * browser (custom-header requests during crawl / search), so they get the
   * same protection as a context-level route. Returns a reason to block, or
   * null/undefined to allow.
   */
  requestGuard?: (url: string) => Promise<string | null | undefined>;
  debugChannel: Partial<{
    activeId: (id: number) => void,
    debugMessage: (msg: string) => void,
    setActionType: (type: string) => void,
    incrementScrapeListIndex: () => void,
    progressUpdate: (current: number, total: number, percentage: number) => void,
  }>
}

/**
 * Class for running the Smart Workflows.
 */
/** A cookie installed from scrape options: what it replaced and the value set. */
interface TrackedScrapeCookie {
  original: any | null;
  installedValue: string;
}

/** Page methods that never navigate, so they keep a recorded goto URL valid. */
const PASSIVE_PAGE_METHODS = new Set([
  'goto', 'waitForLoadState', 'waitForTimeout', 'waitForSelector', 'waitForFunction', 'screenshot',
  'setExtraHTTPHeaders', 'setViewportSize', 'setDefaultTimeout', 'setDefaultNavigationTimeout',
]);

/**
 * Engine actions that leave the main page where it is. crawl is listed so the
 * recorded goto URL survives until the crawl reads it; the crawl then consumes
 * it, because it navigates away and a later crawl must start from there.
 */
const PASSIVE_ENGINE_ACTIONS = new Set([
  'screenshot', 'enqueueLinks', 'scrape', 'scrapeSchema', 'scrapeListAuto', 'scroll', 'flag', 'crawl',
]);

export default class Interpreter extends EventEmitter {
  private workflow: Workflow;

  private initializedWorkflow: Workflow | null;

  private options: InterpreterOptions;

  private concurrency: Concurrency;

  private stopper: Function | null = null;
  
  private isAborted: boolean = false;

  private visualRenderRequired: boolean = false;

  private log: typeof log;

  // private blocker: PlaywrightBlocker | null = null;

  private cumulativeResults: Record<string, any>[] = [];

  private namedResults: Record<string, Record<string, any>> = {};

  private screenshotCounter: number = 0;

  private serializableDataByType: Record<string, Record<string, any>> = {
    scrapeList: {},
    scrapeSchema: {},
    crawl: {},
    search: {}
  };

  private scrapeListCounter: number = 0;

  private pageRequestCounters = new WeakMap<Page, { pending: number }>();

  private totalActions: number = 0;

  private executedActions: number = 0;

  constructor(workflow: WorkflowFile, options?: Partial<InterpreterOptions>) {
    super();
    this.workflow = workflow.workflow;
    this.initializedWorkflow = null;
    this.options = {
      maxRepeats: 5,
      maxConcurrency: 5,
      serializableCallback: (data) => { 
        log(JSON.stringify(data), Level.WARN);
      },
      binaryCallback: () => { log('Received binary data, thrashing them.', Level.WARN); },
      debug: false,
      debugChannel: {},
      ...options,
    };
    this.visualRenderRequired = (options?.type === 'extract');
    this.concurrency = new Concurrency(this.options.maxConcurrency);
    this.log = (...args) => log(...args);

    const error = Preprocessor.validateWorkflow(workflow);
    if (error) {
      throw (error);
    }

    if (this.options.debugChannel?.debugMessage) {
      const oldLog = this.log;
      // @ts-ignore
      this.log = (...args: Parameters<typeof oldLog>) => {
        if (args[1] !== Level.LOG) {
          this.options.debugChannel.debugMessage!(typeof args[0] === 'string' ? args[0] : args[0].message);
        }
        oldLog(...args);
      };
    }

    // PlaywrightBlocker.fromLists(fetch, ['https://easylist.to/easylist/easylist.txt']).then(blocker => {
    //   this.blocker = blocker;
    // }).catch(err => {
    //   this.log(`Failed to initialize ad-blocker: ${err.message}`, Level.ERROR);
    //   // Continue without ad-blocker rather than crashing
    //   this.blocker = null;
    // })
  }

  /**
   * Sets the abort flag to immediately stop all operations
   */
  public abort(): void {
    this.isAborted = true;
  }

  /**
   * Returns the current abort status
   */
  public getIsAborted(): boolean {
    return this.isAborted;
  }

  // private getSelectors(workflow: Workflow, actionId: number): string[] {
  //   const selectors: string[] = [];

  //   // Validate actionId
  //   if (actionId <= 0) {
  //       console.log("No previous selectors to collect.");
  //       return selectors; // Empty array as there are no previous steps
  //   }

  //   // Iterate from the start up to (but not including) actionId
  //   for (let index = 0; index < actionId; index++) {
  //       const currentSelectors = workflow[index]?.where?.selectors;
  //       console.log(`Selectors at step ${index}:`, currentSelectors);

  //       if (currentSelectors && currentSelectors.length > 0) {
  //           currentSelectors.forEach((selector) => {
  //               if (!selectors.includes(selector)) {
  //                   selectors.push(selector); // Avoid duplicates
  //               }
  //           });
  //       }
  //   }

  //   console.log("Collected Selectors:", selectors);
  //   return selectors;
  // }

  private getSelectors(workflow: Workflow): string[] {
    const selectorsSet = new Set<string>();

    if (workflow.length === 0) {
        return [];
    }

    for (let index = workflow.length - 1; index >= 0; index--) {
        const currentSelectors = workflow[index]?.where?.selectors;

        if (currentSelectors && currentSelectors.length > 0) {
            currentSelectors.forEach((selector) => selectorsSet.add(selector));
            return Array.from(selectorsSet);
        }
    }

    return [];
  }


  /**
    * Returns the context object from given Page and the current workflow.\
    * \
    * `workflow` is used for selector extraction - function searches for used selectors to
    * look for later in the page's context.
    * @param page Playwright Page object
    * @param workflow Current **initialized** workflow (array of where-what pairs).
    * @returns {PageState} State of the current page.
    */
  private async getState(page: Page, workflowCopy: Workflow, selectors: string[]): Promise<PageState> {
    /**
     * All the selectors present in the current Workflow
     */
    // const selectors = Preprocessor.extractSelectors(workflow);
    // console.log("Current selectors:", selectors);

    /**
      * Determines whether the element targetted by the selector is [actionable](https://playwright.dev/docs/actionability).
      * @param selector Selector to be queried
      * @returns True if the targetted element is actionable, false otherwise.
      */
    // const actionable = async (selector: string): Promise<boolean> => {
    //   try {
    //     const proms = [
    //       page.isEnabled(selector, { timeout: 10000 }),
    //       page.isVisible(selector, { timeout: 10000 }),
    //     ];

    //     return await Promise.all(proms).then((bools) => bools.every((x) => x));
    //   } catch (e) {
    //     // log(<Error>e, Level.ERROR);
    //     return false;
    //   }
    // };

    /**
      * Object of selectors present in the current page.
      */
    // const presentSelectors: SelectorArray = await Promise.all(
    //   selectors.map(async (selector) => {
    //     if (await actionable(selector)) {
    //       return [selector];
    //     }
    //     return [];
    //   }),
    // ).then((x) => x.flat());

    const presentSelectors: SelectorArray = await Promise.all(
        selectors.map(async (selector) => {
            try {
                await page.waitForSelector(selector, { state: 'attached' });
                return [selector];
            } catch (e) {
                return [];
            }
        }),
    ).then((x) => x.flat());
    
    const action = workflowCopy[workflowCopy.length - 1];

    // console.log("Next action:", action)

    let url: any = page.url();

    if (action && action.where.url !== url && action.where.url !== "about:blank") {
      url = action.where.url;
    }

    return {
      url,
      cookies: (await page.context().cookies([page.url()]))
        .reduce((p, cookie) => (
          {
            ...p,
            [cookie.name]: cookie.value,
          }), {}),
      selectors: presentSelectors,
    };
  }

  /**
   * Tests if the given action is applicable with the given context.
   * @param where Tested *where* condition
   * @param context Current browser context.
   * @returns True if `where` is applicable in the given context, false otherwise
   */
  private applicable(where: Where, context: PageState, usedActions: string[] = []): boolean {
    /**
     * Given two arbitrary objects, determines whether `subset` is a subset of `superset`.\
     * \
     * For every key in `subset`, there must be a corresponding key with equal scalar
     * value in `superset`, or `inclusive(subset[key], superset[key])` must hold.
     * @param subset Arbitrary non-cyclic JS object (where clause)
     * @param superset Arbitrary non-cyclic JS object (browser context)
     * @returns `true` if `subset <= superset`, `false` otherwise.
     */
    const inclusive = (subset: Record<string, unknown>, superset: Record<string, unknown>)
      : boolean => (
      Object.entries(subset).every(
        ([key, value]) => {
          /**
           * Arrays are compared without order (are transformed into objects before comparison).
           */
          const parsedValue = Array.isArray(value) ? arrayToObject(value) : value;

          const parsedSuperset: Record<string, unknown> = {};
          parsedSuperset[key] = Array.isArray(superset[key])
            ? arrayToObject(<any>superset[key])
            : superset[key];

          if ((key === 'url' || key === 'selectors') && 
            Array.isArray(value) && Array.isArray(superset[key]) && 
            value.length === 0 && (superset[key] as any[]).length === 0) {
            return true;
          }

          if (key === 'selectors' && Array.isArray(value) && Array.isArray(superset[key])) {
            return value.some(selector => 
              (superset[key] as any[]).includes(selector)
            );
          }

          // Every `subset` key must exist in the `superset` and
          // have the same value (strict equality), or subset[key] <= superset[key]
          return parsedSuperset[key]
            && (
              (parsedSuperset[key] === parsedValue)
              || ((parsedValue).constructor.name === 'RegExp' && (<RegExp>parsedValue).test(<string>parsedSuperset[key]))
              || (
                (parsedValue).constructor.name !== 'RegExp'
                && typeof parsedValue === 'object' && inclusive(<typeof subset>parsedValue, <typeof superset>parsedSuperset[key])
              )
            );
        },
      )
    );

    // Every value in the "where" object should be compliant to the current state.
    return Object.entries(where).every(
      ([key, value]) => {
        if (operators.includes(<any>key)) {
          const array = Array.isArray(value)
            ? value as Where[]
            : Object.entries(value).map((a) => Object.fromEntries([a]));
          // every condition is treated as a single context

          switch (key as keyof typeof operators) {
            case '$and' as keyof typeof operators:
              return array?.every((x) => this.applicable(x, context));
            case '$or' as keyof typeof operators:
              return array?.some((x) => this.applicable(x, context));
            case '$not' as keyof typeof operators:
              return !this.applicable(<Where>value, context); // $not should be a unary operator
            default:
              throw new Error('Undefined logic operator.');
          }
        } else if (meta.includes(<any>key)) {
          const testRegexString = (x: string) => {
            if (typeof value === 'string') {
              return x === value;
            }

            return (<RegExp><unknown>value).test(x);
          };

          switch (key as keyof typeof meta) {
            case '$before' as keyof typeof meta:
              return !usedActions.find(testRegexString);
            case '$after' as keyof typeof meta:
              return !!usedActions.find(testRegexString);
            default:
              throw new Error('Undefined meta operator.');
          }
        } else {
          // Current key is a base condition (url, cookies, selectors)
          return inclusive({ [key]: value }, context);
        }
      },
    );
  }

  /**
   * Returns the optimal Playwright `waitUntil` navigation strategy based on
   * whether the current operation requires visual rendering.
   *
   * - `'networkidle'`            — used when `visualRenderRequired` (extract mode) is set;
   *                         waits for all sub-resources so the page renders correctly.
   *                         Screenshot capture during crawl/search handles its own
   *                         networkidle wait separately, in captureScreenshotsForCurrentPage.
   * - `'domcontentloaded'` — used for all DOM-only operations (scraping, crawling,
   *                         extraction, search); skips stylesheet/image loading for
   *                         maximum speed.
   *
   * @param blockOverride Pass `true` to force a fully-rendered wait regardless of
   *                          `visualRenderRequired`. Defaults to `false`.
   */
  private getNavigationWaitStrategy(
    blockOverride?: boolean
  ): 'networkidle' | 'domcontentloaded' {
    const finalRequirement = blockOverride ?? this.visualRenderRequired;
    return finalRequirement ? 'networkidle' : 'domcontentloaded';
  }

  /**
   * Returns true if any step in the given `what` block requires a fully
   * rendered page.
   */
  private blockNeedsVisualRender(steps: What[]): boolean {
    return steps.some((s) => {
      if (s.action === 'screenshot') return true;

      const firstArg = Array.isArray(s.args) ? s.args[0] : s.args;
      if (!firstArg || typeof firstArg !== 'object') return false;

      if (s.action === 'scrape') {
        const formats: string[] = firstArg.formats ?? [];
        return formats.some((f: string) => (HEAVY_RENDER_FORMATS as readonly string[]).includes(f));
      }

      if (s.action === 'crawl' || s.action === 'search') {
        const outputFormats: string[] = (firstArg as any).outputFormats ?? [];
        return outputFormats.some((f: string) => (HEAVY_RENDER_FORMATS as readonly string[]).includes(f));
      }

      return false;
    });
  }

  /**
   * If user selected either screenshot-visible or screenshot-fullpage output format,
   * this returns true.
   */
  private screenshotFormatsRequested(): boolean {
    const formats = this.options.formats ?? [];
    return formats.includes('screenshot-visible') || formats.includes('screenshot-fullpage');
  }

  /**
   * The page's full HTML as loaded and rendered, with no cleaning (the rawHtml format).
   * Returns undefined when rawHtml was not requested; '' when capture fails.
   */
  private async captureRawHtmlIfRequested(page: Page): Promise<string | undefined> {
    if (!(this.options.formats ?? []).includes('rawHtml')) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        page.content(),
        new Promise<string>((_, reject) => {
          timer = setTimeout(() => reject(new Error('captureRawHtml timed out')), 15000);
        }),
      ]);
    } catch (error: any) {
      this.log(`Raw HTML capture failed: ${error.message}`, Level.WARN);
      return '';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async captureScreenshotsForCurrentPage(
    page: Page,
    keyPrefix: 'crawl' | 'search',
    pageNumber: number,
  ): Promise<{ screenshotVisible?: string; screenshotFullpage?: string }> {
    const keys: { screenshotVisible?: string; screenshotFullpage?: string } = {};
    if (!this.screenshotFormatsRequested()) return keys;

    const formats = this.options.formats ?? [];

    // Bounded, non-fatal render-readiness before screenshotting.
    // A capped networkidle race lets never-idle pages (chat/ads/websockets) settle
    // without hanging navigation; timeouts here are swallowed, never fatal. Navigation
    // stays on the fast domcontentloaded path (see the crawl/search goto calls).
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await this.waitForImagesLoaded(page);
    await new Promise(resolve => setTimeout(resolve, 1000));

    if (formats.includes('screenshot-visible')) {
      try {
        const buffer = await page.screenshot({ type: 'png' });
        const key = `${keyPrefix}-${pageNumber}-screenshot-visible`;
        await this.options.binaryCallback(
          { name: key, data: buffer, mimeType: 'image/png' },
          'image/png',
        );
        keys.screenshotVisible = key;
      } catch (error: any) {
        this.log(`Failed to capture visible screenshot of ${page.url()}: ${error.message}`, Level.WARN);
      }
    }

    if (formats.includes('screenshot-fullpage')) {
      try {
        const buffer = await page.screenshot({ type: 'png', fullPage: true });
        const key = `${keyPrefix}-${pageNumber}-screenshot-fullpage`;
        await this.options.binaryCallback(
          { name: key, data: buffer, mimeType: 'image/png' },
          'image/png',
        );
        keys.screenshotFullpage = key;
      } catch (error: any) {
        this.log(`Failed to capture full-page screenshot of ${page.url()}: ${error.message}`, Level.WARN);
      }
    }

    return keys;
  }

  /**
   * Returns true if any of the remaining blocks in the workflow require a visual render
   * before the next page navigation.
   */
  private remainingWorkflowNeedsVisualRender(remainingWorkflow: Workflow): boolean {
    if (!remainingWorkflow || remainingWorkflow.length === 0) return false;
    
    for (let i = remainingWorkflow.length - 1; i >= 0; i--) {
      const pair = remainingWorkflow[i];
      if (this.blockNeedsVisualRender(pair.what)) return true;
      if (pair.what.some(s => s.action === 'goto')) return false;
    }
    return false;
  }

  /**
   * Attaches a one-time set of listeners to a page that track how many XHR/fetch
   * requests are currently in flight. Used by waitForPageReady's fallback
   * path as a faster, more accurate readiness signal than a fixed network-quiet
   * window. Safe to call repeatedly — it's a no-op after the first call per page.
   */
  private ensurePageListeners(page: Page): void {
    if (this.pageRequestCounters.has(page)) return;
    const counter = { pending: 0 };
    this.pageRequestCounters.set(page, counter);
    page.on('request', (req) => {
      if (req.resourceType() === 'xhr' || req.resourceType() === 'fetch') {
        counter.pending++;
      }
    });
    page.on('requestfinished', (req) => {
      if (req.resourceType() === 'xhr' || req.resourceType() === 'fetch') {
        counter.pending = Math.max(0, counter.pending - 1);
      }
    });
    page.on('requestfailed', (req) => {
      if (req.resourceType() === 'xhr' || req.resourceType() === 'fetch') {
        counter.pending = Math.max(0, counter.pending - 1);
      }
    });
  }

  /**
   * Scans the remaining workflow to find the next meaningful extraction selector.
   */
  private getUpcomingExtractionSelector(remainingWorkflow: Workflow): string | null {
    if (!remainingWorkflow || remainingWorkflow.length === 0) return null;
    
    for (let i = remainingWorkflow.length - 1; i >= 0; i--) {
      const pair = remainingWorkflow[i];
      for (const s of pair.what) {
        if (s.action === 'goto') return null;

        if (s.action === 'scrapeList' || s.action === 'scrapeSchema') {
          const firstArg = Array.isArray(s.args) ? s.args[0] : s.args;
          if (firstArg?.listSelector) return firstArg.listSelector;
          if (firstArg?.fields) {
            const firstField = Object.values(firstArg.fields)[0] as any;
            if (firstField?.selector) return firstField.selector;
          }
          if (firstArg?.selector) return firstArg.selector;
        }
      }
    }
    return null;
  }

  /**
   * Best-effort overlay/modal dismissal. Called before reading page content in the
   * crawl and search-scrape robot types (which have no recorded close-button clicks).
   * Silently swallows all errors so it can never break a run.
   */
  private async dismissOverlays(page: Page): Promise<void> {
    try {
      await page.keyboard.press('Escape').catch(() => {});
      await new Promise(r => setTimeout(r, 400));
      const clicked = await page.evaluate(() => {
        function isVisible(el: Element): boolean {
          const rect = (el as HTMLElement).getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        }
        // A disabled control ignores click(), and a control covered by another
        // layer would take a click meant for the foreground pop-up. Skip both so
        // a usable close control later in the list still gets tried.
        function isClickable(el: Element): boolean {
          // Selectors often match an icon inside the real control (e.g. a span
          // with pointer-events: none); judge the enclosing control instead.
          const control = el.closest('button, [role="button"], a, input, summary') || el;
          if ((control as HTMLButtonElement).disabled || control.getAttribute('aria-disabled') === 'true') return false;
          const r = control.getBoundingClientRect();
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          // elementFromPoint only answers inside the viewport; don't reject what it can't test.
          if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return true;
          const hit = document.elementFromPoint(x, y);
          return !!hit && (hit === control || control.contains(hit));
        }

        // Only buttons inside a pop-up layer may be clicked. A bare "×" or
        // "Close" button elsewhere is page content (a removable filter chip, a
        // calculator row, a tab) and clicking it changes what gets scraped.
        function inOverlay(el: Element): boolean {
          const vw = window.innerWidth, vh = window.innerHeight;
          for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
            const role = n.getAttribute('role');
            if (role === 'dialog' || role === 'alertdialog' || n.getAttribute('aria-modal') === 'true') return true;
            if (n.tagName === 'DIALOG' && (n as HTMLDialogElement).open) return true;
            if (window.getComputedStyle(n).position === 'fixed') {
              // A fixed layer counts when it covers the page: it blocks the
              // viewport centre or a large share of it. Thin fixed bars and
              // sidebars are layout, not something to close.
              const r = n.getBoundingClientRect();
              const blocksCentre = r.left <= vw / 2 && r.right >= vw / 2 && r.top <= vh / 2 && r.bottom >= vh / 2;
              const area = (Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))) / (vw * vh || 1);
              const hinted = /modal|popup|pop-up|dialog|overlay|lightbox|newsletter|cookie|consent/i.test(String((n as HTMLElement).className || '') + ' ' + (n.id || ''));
              if (blocksCentre || area > 0.3 || hinted) return true;
              // A non-qualifying fixed element (e.g. a corner close button or a thin
              // toolbar) may still sit inside a dialog, so keep walking up.
            }
          }
          return false;
        }
        const SELECTORS = [
          '[role="dialog"] [aria-label*="close" i]',
          '[role="dialog"] [aria-label*="关闭"]',
          '[role="alertdialog"] [aria-label*="close" i]',
          '[role="alertdialog"] button',
          '[class*="modal" i] [class*="close" i]',
          '[class*="popup" i] [class*="close" i]',
          '[class*="dialog" i] [class*="close" i]',
          '[class*="overlay" i] [class*="close" i]',
          '[class*="modal" i] [class*="dismiss" i]',
          'button[aria-label*="close" i]',
          'button[aria-label*="关闭"]',
          'button[class*="close" i]',
          '.close-button', '.btn-close', '.modal__close',
        ];
        for (const sel of SELECTORS) {
          try {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              if (isVisible(el) && inOverlay(el) && isClickable(el)) { (el as HTMLElement).click(); return true; }
            }
          } catch {}
        }

        const CLOSE_LABELS = new Set(['×','✕','✖','x','X','Close','close','关闭','Dismiss','dismiss','Got it','知道了','我知道了']);
        const candidates = Array.from(document.querySelectorAll('button, [role="button"], a[href="#"]'));
        for (const el of candidates) {
          const text = (el as HTMLElement).innerText?.trim() || el.getAttribute('aria-label') || '';
          if (CLOSE_LABELS.has(text) && isVisible(el) && inOverlay(el) && isClickable(el)) {
            (el as HTMLElement).click();
            return true;
          }
        }
        return false;
      }).catch(() => false);
      if (clicked) await new Promise(r => setTimeout(r, 700));
    } catch {}
  }

  /**
   * Function to wait for images to load.
   */
  private async waitForImagesLoaded(page: Page): Promise<void> {
    await page.waitForFunction(
      () => Array.from(document.images).every(img => img.complete),
      { timeout: 5000 }
    ).catch(() => {});
  }

  /**
   * Waits for the page to be ready for extraction/scraping.
   *
   * Fast path: if the upcoming workflow names a specific extraction selector,
   * wait for that selector directly — this is the most accurate and usually the
   * quickest signal available, and is unique to this interpreter (mx-cloud's own
   * copy of this lookup was unused dead code).
   *
   * Fallback path: when no target selector is known (or it doesn't show up in
   * time), wait via requestIdleCallback plus a live count of in-flight XHR/fetch
   * requests (tracked by ensurePageListeners) instead of a fixed network-quiet
   * window and DOM-text-length polling — faster and more deterministic.
   */
  private static readonly PAGE_READY_TIMEOUT_MS = 15000;

  /** Last URL a workflow `goto` step asked each page to load (before redirects). */
  private lastGotoUrl = new WeakMap<Page, string>();

  /**
   * Applies request-level scrape options (headers, cookies, ad blocking) to a
   * page before it navigates. Returns `restore`, which undoes the page-level
   * changes, and `setHeaderScope`, which sets the URL(s) whose origins may
   * receive the custom headers (see utils/scopedHeaders): third-party
   * resources and redirects away from them never receive them. Every step is best-effort: a failure is
   * logged and the scrape carries on without it.
   */
  private async applyScrapeOptionsToPage(
    page: Page,
    opts: PageScrapeOptions,
    targetUrl: string,
  ): Promise<{
    restore: () => Promise<void>;
    setHeaderScope: (...urls: string[]) => void;
    landedUrl: (url: string) => string;
  }> {
    const restores: Array<() => Promise<void>> = [];

    // Cookies this action sets, keyed JSON [name, domain, path], with the cookie each one
    // replaced (null when none). Used to undo them afterwards and to avoid
    // re-setting a cookie the server has since rotated.
    const cookieTracker = new Map<string, TrackedScrapeCookie>();
    this.scrapeCookieTrackers.set(page, cookieTracker);
    restores.push(async () => {
      if (this.scrapeCookieTrackers.get(page) === cookieTracker) this.scrapeCookieTrackers.delete(page);
      const context = page.context();
      const current = await context.cookies().catch(() => [] as any[]);
      for (const [key, { original, installedValue }] of cookieTracker) {
        const [name, domain, path] = JSON.parse(key) as [string, string, string];
        const live = current.find((c: any) => c.name === name && c.domain === domain && c.path === path);
        // The server replaced the cookie we installed (e.g. a rotated session):
        // keep its value rather than rolling back.
        if (live && live.value !== installedValue) continue;
        await context.clearCookies({ name, domain, path }).catch(() => {});
        if (original) await context.addCookies([original]).catch(() => {});
      }
    });

    await this.addScrapeCookies(page, opts, targetUrl);

    const route = await this.installRequestOptionsRoute(page, opts, targetUrl);
    restores.push(route.restore);

    return {
      restore: async () => {
        for (const restore of restores.reverse()) {
          await restore().catch(() => {});
        }
      },
      setHeaderScope: route.setHeaderScope,
      landedUrl: route.landedUrl,
    };
  }

  /**
   * The page-level part of request options: custom headers (scoped to the
   * page being opened, see utils/scopedHeaders) and ad blocking, through a
   * route on this page only. Used for the main page and for each extra crawl
   * worker page. `landedUrl` maps a URL the browser shows to where an in-scope
   * redirect chain fulfilled for it actually ended.
   */
  private async installRequestOptionsRoute(page: Page, opts: PageScrapeOptions, targetUrl: string): Promise<{
    restore: () => Promise<void>;
    setHeaderScope: (...urls: string[]) => void;
    landedUrl: (url: string) => string;
  }> {
    const headers = opts.headers && Object.keys(opts.headers).length > 0 ? opts.headers : undefined;
    let headerScope: string[] = targetUrl ? headerScopeFor(targetUrl) : [];
    // Documents served from an in-scope redirect chain keep the requested URL
    // in the browser; this maps it to where the chain ended.
    const redirectedTo = new Map<string, string>();
    let restore: () => Promise<void> = async () => {};
    if (headers || opts.blockAds) {
      // Headers are added per request through a route rather than
      // page.setExtraHTTPHeaders, which replaces (and cannot read back) any
      // headers the page already had and would send them to every host.
      const handler = (route: any) => {
        const request = route.request();
        if (opts.blockAds) {
          let host = '';
          try { host = new URL(request.url()).hostname; } catch {}
          if (host && isAdHost(host)) return route.abort('blockedbyclient').catch(() => {});
        }
        if (!headers) return route.fallback().catch(() => {});
        return routeWithScopedHeaders(route, {
          headers,
          inScope: (url) => isInHeaderScope(url, headerScope),
          timeout: opts.timeout ?? 30000,
          isBlocked: this.options.requestGuard,
          onDocumentUrl: (from, to) => {
            if (from === to) redirectedTo.delete(from);
            else redirectedTo.set(from, to);
          },
        });
      };
      try {
        await page.route('**/*', handler);
        restore = () => page.unroute('**/*', handler);
      } catch (err: any) {
        this.log(`Custom headers / ad blocking could not be enabled: ${err?.message}`, Level.WARN);
      }
    }
    return {
      restore,
      setHeaderScope: (...urls: string[]) => { headerScope = [...new Set(urls.flatMap(headerScopeFor))]; },
      landedUrl: (url: string) => redirectedTo.get(url) ?? url,
    };
  }

  /** Cookie bookkeeping for the crawl / search currently running on each page. */
  private scrapeCookieTrackers = new WeakMap<Page, Map<string, TrackedScrapeCookie>>();

  /**
   * Adds the scrape options' cookies to the page's context; domain defaults to
   * the target URL's host. Within one crawl / search a cookie is set only once
   * per name, domain and path, so a value the server issued since is kept.
   */
  private async addScrapeCookies(page: Page, opts: PageScrapeOptions, targetUrl: string): Promise<void> {
    if (!opts.cookies || opts.cookies.length === 0) return;
    const tracker = this.scrapeCookieTrackers.get(page);
    let host = '';
    try { host = new URL(targetUrl).hostname; } catch {}
    for (const cookie of opts.cookies) {
      // Lowercased as the browser stores it (a leading dot is kept), so the
      // tracker finds the cookie it replaces and cleanup removes the right one.
      const domain = (cookie.domain || host).toLowerCase();
      if (!domain) continue;
      const path = cookie.path || '/';
      const key = JSON.stringify([cookie.name, domain, path]);
      if (tracker?.has(key)) continue;
      try {
        if (tracker) {
          const existing = (await page.context().cookies())
            .find(c => c.name === cookie.name && c.domain === domain && c.path === path);
          tracker.set(key, { original: existing ?? null, installedValue: cookie.value });
        }
        await page.context().addCookies([{ name: cookie.name, value: cookie.value, domain, path }]);
      } catch (err: any) {
        this.log(`Cookie "${cookie.name}" could not be set: ${err?.message}`, Level.WARN);
      }
    }
  }

  /** waitForPageReady plus the scrape options' waitForSelector / waitFor. */
  private async waitForPageReadyWithOptions(page: Page, upcomingWorkflow: Workflow, opts: PageScrapeOptions): Promise<void> {
    await this.waitForPageReady(page, upcomingWorkflow, opts.waitForSelector);
    if (opts.waitFor && opts.waitFor > 0 && !page.isClosed()) {
      await page.waitForTimeout(opts.waitFor).catch(() => {});
    }
  }

  /**
   * Applies includeTags / excludeTags to captured HTML (`fallback`), parsed
   * into a detached document in the page's context, so the result always
   * belongs to the captured document even if the page has moved on since.
   * Exclusions are removed first; when include selectors are given only the
   * outermost matching elements are kept. Invalid selectors are skipped.
   * Returns `fallback` when there is nothing to do or filtering fails.
   */
  private async filterPageHtml(page: Page, opts: PageScrapeOptions, fallback: string): Promise<string> {
    if (!opts.includeTags && !opts.excludeTags) return fallback;
    try {
      const result = await page.evaluate(({ include, exclude, html }) => {
        const invalid: string[] = [];
        const select = (root: ParentNode, sel: string): Element[] => {
          try { return Array.from(root.querySelectorAll(sel)); } catch { invalid.push(sel); return []; }
        };
        // A detached document (scripts do not run), so selectors can also match <html> itself.
        const clone = new DOMParser().parseFromString(html, 'text/html');
        for (const sel of exclude) select(clone, sel).forEach(el => el.remove());
        if (include.length === 0) return { html: clone.documentElement?.outerHTML ?? '', invalid, empty: false };
        const matched = new Set<Element>();
        for (const sel of include) select(clone, sel).forEach(el => matched.add(el));
        const kept: string[] = [];
        clone.querySelectorAll('*').forEach(el => {
          if (!matched.has(el)) return;
          for (let p = el.parentElement; p; p = p.parentElement) if (matched.has(p)) return;
          kept.push(el.outerHTML);
        });
        return { html: kept.join('\n'), invalid, empty: matched.size === 0 };
      }, { include: opts.includeTags || [], exclude: opts.excludeTags || [], html: fallback });
      for (const sel of result.invalid) this.log(`Ignoring invalid selector "${sel}"`, Level.WARN);
      if (result.empty) this.log('includeTags matched no elements; output is empty', Level.WARN);
      return result.html;
    } catch (err: any) {
      this.log(`Tag filtering failed: ${err?.message}`, Level.WARN);
      return fallback;
    }
  }

  private async waitForPageReady(page: Page, upcomingWorkflow: Workflow = [], contentSelector?: string | (string | undefined)[]): Promise<void> {
    this.ensurePageListeners(page);
    const counter = this.pageRequestCounters.get(page)!;
    try {
      const targetSelector = this.getUpcomingExtractionSelector(upcomingWorkflow);

      if (targetSelector) {
        const found = await page.waitForSelector(targetSelector, { timeout: 8000 }).catch(() => null);
        if (found) {
          await new Promise(resolve => setTimeout(resolve, 200));
          if (contentSelector) {
            await this.waitForContentSelector(page, contentSelector);
          }
          return;
        }
      }

      await page.evaluate(() => new Promise<void>((resolve) => {
        if ('requestIdleCallback' in window) {
          (window as any).requestIdleCallback(() => resolve(), { timeout: 3000 });
        } else {
          setTimeout(resolve, 300);
        }
      })).catch(() => {});

      const deadline = Date.now() + 8000;
      while (counter.pending > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }

      await page.evaluate(() => new Promise<void>((resolve) => {
        if ('requestIdleCallback' in window) {
          (window as any).requestIdleCallback(() => resolve(), { timeout: 2000 });
        } else {
          setTimeout(resolve, 200);
        }
      })).catch(() => {});

      if (contentSelector) {
        await this.waitForContentSelector(page, contentSelector);
      }
    } catch (e) {
    }
  }

  /**
   * Polls the live DOM for one or more selectors until at least `minCount`
   * matching elements exist AND that count has been stable (unchanged) for
   * `stabilityWindowMs`, or until `timeoutMs` elapses — whichever comes first.
   *
   * Returns `true` if the content was found (and stable), `false` if the
   * timeout elapsed first. Never throws.
   */
  private async waitForContentSelector(
    page: Page,
    selector: string | (string | undefined)[],
    options: { timeoutMs?: number; minCount?: number; pollIntervalMs?: number; stabilityWindowMs?: number } = {}
  ): Promise<boolean> {
    const selectors = (Array.isArray(selector) ? selector : [selector])
      .filter((s): s is string => typeof s === 'string' && s.trim() !== '');
    if (selectors.length === 0) return true;

    const timeoutMs = options.timeoutMs ?? Interpreter.PAGE_READY_TIMEOUT_MS;
    const minCount = options.minCount ?? 1;
    const pollIntervalMs = options.pollIntervalMs ?? 250;
    const stabilityWindowMs = options.stabilityWindowMs ?? 400;
    const deadline = Date.now() + timeoutMs;

    const isXPathSelector = (sel: string): boolean =>
      sel.startsWith('//') || sel.startsWith('./') || sel.includes('::') ||
      sel.includes('contains(@') || sel.includes('@class=') || sel.includes('@id=');

    const countForSelector = async (sel: string): Promise<number> => {
      try {
        if (isXPathSelector(sel)) {
          return await page.evaluate((xp: string) => {
            try {
              const result = document.evaluate(xp, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
              return result.snapshotLength;
            } catch {
              return 0;
            }
          }, sel);
        }
        return await page.evaluate((cssSel: string) => {
          try {
            return document.querySelectorAll(cssSel).length;
          } catch {
            return 0;
          }
        }, sel);
      } catch {
        return 0;
      }
    };

    let lastCount = -1;
    let stableSince = 0;

    while (Date.now() < deadline) {
      if (this.isAborted) return false;

      const counts = await Promise.all(selectors.map(countForSelector));
      const total = counts.reduce((a, b) => a + b, 0);

      if (total >= minCount && total === lastCount) {
        if (stableSince === 0) stableSince = Date.now();
        if (Date.now() - stableSince >= stabilityWindowMs) return true;
      } else {
        lastCount = total;
        stableSince = 0;
      }

      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    return false;
  }

  /**
 * Given a Playwright's page object and a "declarative" list of actions, this function
 * calls all mentioned functions on the Page object.\
 * \
 * Manipulates the iterator indexes (experimental feature, likely to be removed in
 * the following versions of maxun-core)
 * @param page Playwright Page object
 * @param steps Array of actions.
 */
  private async carryOutSteps(page: Page, steps: What[], currentWorkflow?: Workflow): Promise<void> {
    if (this.isAborted) {
      this.log('Workflow aborted, stopping execution', Level.WARN);
      return;
    }

    /**
     * Defines overloaded (or added) methods/actions usable in the workflow.
     * If a method overloads any existing method of the Page class, it accepts the same set
     * of parameters *(but can override some!)*\
     * \
     * Also, following piece of code defines functions to be run in the browser's context.
     * Beware of false linter errors - here, we know better!
     */
    const wawActions: Record<CustomFunctions, (...args: any[]) => void> = {
      screenshot: async (
        params: PageScreenshotOptions,
        nameOverride?: string
      ) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType("screenshot");
        }

        await this.waitForImagesLoaded(page);

        const screenshotBuffer = await page.screenshot({
          ...params,
          path: undefined,
        });

        const explicitName = (typeof nameOverride === 'string' && nameOverride.trim().length > 0) ? nameOverride.trim() : null;
        let screenshotName: string;

        if (explicitName) {
          screenshotName = explicitName;
        } else {
          this.screenshotCounter += 1;
          screenshotName = `Screenshot ${this.screenshotCounter}`;
        }

        await this.options.binaryCallback(
          {
            name: screenshotName,
            data: screenshotBuffer,
            mimeType: "image/png",
          },
          "image/png"
        );
      },
      enqueueLinks: async (selector: string) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('enqueueLinks');
        }

        const links: string[] = await page.locator(selector)
          .evaluateAll(
            // @ts-ignore
            (elements) => elements.map((a) => a.href).filter((x) => x),
          );
        const context = page.context();

        for (const link of links) {
          // eslint-disable-next-line
          this.concurrency.addJob(async () => {
            let newPage = null;
            try {
              newPage = await context.newPage();
              await newPage.goto(link, { waitUntil: this.getNavigationWaitStrategy() });
              await this.runLoop(newPage, this.initializedWorkflow!);
            } catch (e) {
              // `runLoop` uses soft mode, so it recovers from it's own exceptions
              // but newPage(), goto() and waitForLoadState() don't (and will kill
              // the interpreter by throwing).
              this.log(<Error>e, Level.ERROR);
            } finally {
              if (newPage && !newPage.isClosed()) {
                try {
                  await newPage.close();
                } catch (closeError) {
                  this.log('Failed to close enqueued page', Level.WARN);
                }
              }
            }
          });
        }
        await page.close();
      },
      scrape: async (selector?: string) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('scrape');
        }

        await this.waitForPageReady(page, [{
          action: 'scrape',
          args: [selector]
        } as any]);

        await this.ensureScriptsLoaded(page);

        const scrapeResults: Record<string, string>[] = await page.evaluate((s) => window.scrape(s ?? null), selector);
        await this.options.serializableCallback(scrapeResults);
      },

      scrapeSchema: async (schema: Record<string, { selector: string; tag: string, attribute: string; shadow: string}>, actionName: string = "") => {
        if (this.isAborted) {
          this.log('Workflow aborted, stopping scrapeSchema', Level.WARN);
          return;
        }

        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('scrapeSchema');
        }

        const schemaSelectors = Object.values(schema).flatMap((fieldConfig: any) => [
          fieldConfig?.selector,
          fieldConfig?.fallbackSelector,
        ]);
        await this.waitForPageReady(page, [{
          action: 'scrapeSchema',
          args: [schema]
        } as any], schemaSelectors);

        if (this.options.mode && this.options.mode === 'editor') {
          await this.options.serializableCallback({});
          return;
        }
      
        await this.ensureScriptsLoaded(page);
      
      const normalizedSchema = Object.fromEntries(
          Object.entries(schema).map(([key, value]) => [
            key,
            typeof value === 'string'
              ? { selector: value, tag: '', attribute: 'innerText', shadow: '' }
              : value,
          ])
        );

        const scrapeResult = await page.evaluate((schemaObj) => window.scrapeSchema(schemaObj), normalizedSchema);
      
        if (!this.cumulativeResults || !Array.isArray(this.cumulativeResults)) {
          this.cumulativeResults = [];
        }
      
        const resultToProcess = Array.isArray(scrapeResult) ? scrapeResult[0] : scrapeResult;
        
        if (this.cumulativeResults.length === 0) {
          const newRow: Record<string, any> = {};
          Object.entries(resultToProcess).forEach(([key, value]) => {
            if (value !== undefined) {
              newRow[key] = value;
            }
          });
          this.cumulativeResults.push(newRow);
        } else {
          const lastRow = this.cumulativeResults[this.cumulativeResults.length - 1];
          const newResultKeys = Object.keys(resultToProcess).filter(key => resultToProcess[key] !== undefined);
          const hasRepeatedKeys = newResultKeys.some(key => lastRow.hasOwnProperty(key));
          
          if (hasRepeatedKeys) {
            const newRow: Record<string, any> = {};
            Object.entries(resultToProcess).forEach(([key, value]) => {
              if (value !== undefined) {
                newRow[key] = value;
              }
            });
            this.cumulativeResults.push(newRow);
          } else {
            Object.entries(resultToProcess).forEach(([key, value]) => {
              if (value !== undefined) {
                lastRow[key] = value;
              }
            });
          }
        }
      
        const actionType = "scrapeSchema";
        const name = actionName || "Texts";

        if (!this.namedResults[actionType]) this.namedResults[actionType] = {};
        this.namedResults[actionType][name] = this.cumulativeResults;

        if (!this.serializableDataByType[actionType]) this.serializableDataByType[actionType] = {};
        if (!this.serializableDataByType[actionType][name]) {
          this.serializableDataByType[actionType][name] = [];
        }

        this.serializableDataByType[actionType][name] = [...this.cumulativeResults];

        await this.options.serializableCallback({
          scrapeList: this.serializableDataByType['scrapeList'],
          scrapeSchema: this.serializableDataByType['scrapeSchema'],
          crawl: this.serializableDataByType['crawl'] || {},
          search: this.serializableDataByType['search'] || {}
        });
      },

      scrapeList: async (config: { listSelector: string, fields: any, limit?: number, pagination: any }, actionName: string = "") => {
        if (this.isAborted) {
          this.log('Workflow aborted, stopping scrapeList', Level.WARN);
          return;
        }

        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('scrapeList');
        }

        if (this.options.mode && this.options.mode === 'editor') {
          await this.options.serializableCallback({});
          return;
        }

        try {
          await this.ensureScriptsLoaded(page);

          if (this.options.debugChannel?.incrementScrapeListIndex) {
            this.options.debugChannel.incrementScrapeListIndex();
          }

          let scrapeResults: any[] = [];
          let paginationUsed = false;

          if (!config.pagination) {
            const SCRAPE_RETRIES = 2;
            const SCRAPE_RETRY_DELAY = 500;
            for (let attempt = 0; attempt <= SCRAPE_RETRIES; attempt++) {
              scrapeResults = await page.evaluate((cfg) => {
                try {
                  return window.scrapeList(cfg);
                } catch (error: any) {
                  console.warn('ScrapeList evaluation failed:', error.message);
                  return [];
                }
              }, config);
              if (scrapeResults.length > 0) break;
              if (attempt < SCRAPE_RETRIES) {
                this.log(`ScrapeList returned empty on attempt ${attempt + 1}, retrying in ${SCRAPE_RETRY_DELAY}ms...`, Level.WARN);
                await new Promise(r => setTimeout(r, SCRAPE_RETRY_DELAY));
              }
            }
          } else {
            paginationUsed = true;
            scrapeResults = await this.handlePagination(page, config, actionName);
          }

          if (!Array.isArray(scrapeResults)) {
            scrapeResults = [];
          }

          console.log(`ScrapeList completed with ${scrapeResults.length} results`);

          if (!paginationUsed) {
            const actionType = "scrapeList";
            let name = actionName || "";

            if (!name || name.trim() === "") {
              this.scrapeListCounter++;
              name = `List ${this.scrapeListCounter}`;
            }

            if (!this.serializableDataByType[actionType]) this.serializableDataByType[actionType] = {};
            if (!this.serializableDataByType[actionType][name]) {
              this.serializableDataByType[actionType][name] = [];
            }

            this.serializableDataByType[actionType][name].push(...scrapeResults);

            await this.options.serializableCallback({
              scrapeList: this.serializableDataByType['scrapeList'],
              scrapeSchema: this.serializableDataByType['scrapeSchema']
            });
          }
        } catch (error: any) {
          console.error('ScrapeList action failed completely:', error.message);

          const actionType = "scrapeList";
          let name = actionName || "";

          if (!name || name.trim() === "") {
            this.scrapeListCounter++;
            name = `List ${this.scrapeListCounter}`;
          }

          if (!this.namedResults[actionType]) this.namedResults[actionType] = {};
          this.namedResults[actionType][name] = [];

          if (!this.serializableDataByType[actionType]) this.serializableDataByType[actionType] = {};
          this.serializableDataByType[actionType][name] = [];

          await this.options.serializableCallback({
            scrapeList: this.serializableDataByType['scrapeList'],
            scrapeSchema: this.serializableDataByType['scrapeSchema']
          });
        }
      },

      scrapeListAuto: async (config: { listSelector: string }) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('scrapeListAuto');
        }

        await this.ensureScriptsLoaded(page);

        const scrapeResults: { selector: string, innerText: string }[] = await page.evaluate((listSelector) => {
          return window.scrapeListAuto(listSelector);
        }, config.listSelector);

        await this.options.serializableCallback(scrapeResults);
      },

      scroll: async (pages?: number) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('scroll');
        }

        await page.evaluate(async (pagesInternal) => {
          for (let i = 1; i <= (pagesInternal ?? 1); i += 1) {
            // @ts-ignore
            window.scrollTo(0, window.scrollY + window.innerHeight);
          }
        }, pages ?? 1);
      },

      script: async (code: string) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('script');
        }

        try {
          const AsyncFunction: FunctionConstructor = Object.getPrototypeOf(
            async () => { },
          ).constructor;
          const x = new AsyncFunction('page', 'log', code);
          await x(page, this.log);
        } catch (error: any) {
          this.log(`Script execution failed: ${error.message}`, Level.ERROR);
          throw new Error(`Script execution error: ${error.message}`);
        }
      },

      crawl: async (crawlConfig: {
        mode: 'domain' | 'subdomain' | 'path';
        limit: number;
        maxDepth: number;
        includePaths: string[];
        excludePaths: string[];
        useSitemap: boolean;
        followLinks: boolean;
        respectRobots: boolean;
        scrapeOptions?: PageScrapeOptions;
        /** Follow links to other sites (still bounded by limit/maxDepth, robots.txt and the browser's navigation guard). */
        allowExternalLinks?: boolean;
        /** URLs that differ only in their query string are one page. */
        ignoreQueryParameters?: boolean;
        /** Pages processed in parallel, 1..10 (default 3). */
        concurrency?: number;
      }) => {
        if (this.isAborted) {
          this.log('Workflow aborted, stopping crawl', Level.WARN);
          return;
        }

        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('crawl');
        }

        this.log('Starting crawl operation', Level.LOG);

        let restoreCrawlOptions: () => Promise<void> = async () => {};
        let setCrawlHeaderScope: (...urls: string[]) => void = () => {};
        let crawlLandedUrl: (url: string) => string = (url) => url;
        // Header scope / redirect mapping of each crawl worker page (scoped
        // header routes are per page; see installRequestOptionsRoute).
        const workerRoutes = new Map<Page, { setHeaderScope: (...urls: string[]) => void; landedUrl: (url: string) => string }>();
        /** The URL of the document `p` shows (fragment dropped), after header-scoped redirects. */
        const landedDocumentUrl = (p: Page, href: string): string => {
          const bare = href.replace(/#.*$/, '');
          return workerRoutes.get(p)?.landedUrl(bare) ?? bare;
        };
        try {
          const currentUrl = page.url();
          this.log(`Current page URL: ${currentUrl}`, Level.LOG);

          if (!currentUrl || currentUrl === 'about:blank' || currentUrl === '') {
            this.log('Page not yet navigated, waiting for navigation...', Level.WARN);
            await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
          }

          const crawlScrapeOptions = normalizeScrapeOptions(crawlConfig.scrapeOptions, false);
          // The preliminary navigation ran without the crawl's headers / cookies and
          // may have been redirected (e.g. to a login page); seed from the URL the
          // workflow asked for so the crawl loads it again with the options applied.
          const requestedUrl = this.lastGotoUrl.get(page);
          // The crawl consumes the recorded URL: it navigates away from it, so a
          // later crawl must seed from wherever this one leaves the page.
          this.lastGotoUrl.delete(page);
          const needsRequestOptions = !!(crawlScrapeOptions.headers || crawlScrapeOptions.cookies?.length);
          let baseUrl = needsRequestOptions && requestedUrl ? requestedUrl : page.url();

          ({ restore: restoreCrawlOptions, setHeaderScope: setCrawlHeaderScope, landedUrl: crawlLandedUrl } =
            await this.applyScrapeOptionsToPage(page, crawlScrapeOptions, baseUrl));
          workerRoutes.set(page, { setHeaderScope: setCrawlHeaderScope, landedUrl: crawlLandedUrl });
          // Custom headers go to the site the crawl was started on (the URL the
          // workflow opened, its www twin and https upgrade) on every worker page,
          // never to other origins the crawl reaches (subdomains, external links),
          // their robots.txt, or third-party resources.
          const crawlHeaderScope = requestedUrl || baseUrl;

          if (needsRequestOptions && requestedUrl) {
            // Reload with the options applied and scope the crawl to where the
            // authenticated request lands (e.g. example.com -> www.example.com).
            try {
              await page.goto(requestedUrl, { waitUntil: 'domcontentloaded', timeout: crawlScrapeOptions.timeout ?? 30000 });
              const landed = crawlLandedUrl(page.url());
              if (/^https?:/i.test(landed)) baseUrl = landed;
            } catch (err: any) {
              this.log(`Reloading ${requestedUrl} with request options failed: ${err?.message}`, Level.WARN);
            }
          }
          this.log(`Using base URL for crawl: ${baseUrl}`, Level.LOG);

          const parsedBase = new URL(baseUrl);
          const baseDomain = parsedBase.hostname;

          let robotRules: RobotRules = emptyRobotRules();

          if (crawlConfig.respectRobots) {
            this.log('Fetching robots.txt...', Level.LOG);
            try {
              const robotsUrl = `${parsedBase.protocol}//${parsedBase.host}/robots.txt`;

              const robotsContent = await page.evaluate((url) => {
                return new Promise<string>((resolve) => {
                  const xhr = new XMLHttpRequest();
                  xhr.open('GET', url, true);
                  xhr.onload = function() {
                    if (xhr.status === 200) {
                      resolve(xhr.responseText);
                    } else {
                      resolve('');
                    }
                  };
                  xhr.onerror = function() {
                    resolve('');
                  };
                  xhr.send();
                });
              }, robotsUrl);

              if (robotsContent) {
                robotRules = parseRobotsContent(robotsContent);
                this.log(`Robots.txt parsed: ${robotRules.disallowedPaths.length} disallowed paths, ${robotRules.allowedPaths.length} allowed paths, crawl-delay: ${robotRules.crawlDelay || 'none'}`, Level.LOG);
              } else {
                this.log('No robots.txt found or not accessible, proceeding without restrictions', Level.WARN);
              }
            } catch (error: any) {
              this.log(`Failed to fetch robots.txt: ${error.message}, proceeding without restrictions`, Level.WARN);
            }
          }

          const allowExternalLinks = crawlConfig.allowExternalLinks === true;
          const ignoreQueryParameters = crawlConfig.ignoreQueryParameters === true;

          const isBaseOrigin = (url: string): boolean => {
            try { return new URL(url).origin === parsedBase.origin; } catch { return false; }
          };

          // The start page's robots.txt applies to its own origin; other origins
          // (subdomains, external links) are checked against their own robots.txt
          // right before they are visited (see robotsPolicyFor).
          const isUrlAllowedByRobots = (url: string): boolean => {
            if (!crawlConfig.respectRobots || !isBaseOrigin(url)) return true;
            return isAllowedByRobotsRules(robotRules, url);
          };

          const isUrlAllowedByConfig = (url: string): boolean => {
            try {
              const urlObj = new URL(url);

              if (allowExternalLinks) {
                // Scope (mode) is dropped for discovered links; the other filters still apply.
                if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return false;
              } else if (crawlConfig.mode === 'domain') {
                if (urlObj.hostname !== baseDomain) return false;
              } else if (crawlConfig.mode === 'subdomain') {
                if (!urlObj.hostname.endsWith(`.${baseDomain}`) && urlObj.hostname !== baseDomain) return false;
              } else if (crawlConfig.mode === 'path') {
                if (urlObj.hostname !== baseDomain || !urlObj.pathname.startsWith(parsedBase.pathname)) return false;
              }

              if (crawlConfig.includePaths && crawlConfig.includePaths.length > 0) {
                const matches = crawlConfig.includePaths.some(pattern => {
                  try {
                    const regex = new RegExp(pattern);
                    return regex.test(url);
                  } catch {
                    return url.includes(pattern);
                  }
                });
                if (!matches) return false;
              }

              if (crawlConfig.excludePaths && crawlConfig.excludePaths.length > 0) {
                const matches = crawlConfig.excludePaths.some(pattern => {
                  try {
                    const regex = new RegExp(pattern);
                    return regex.test(url);
                  } catch {
                    return url.includes(pattern);
                  }
                });
                if (matches) return false;
              }

              return true;
            } catch (error: any) {
              return false;
            }
          };

          const normalizeUrl = (url: string): string => {
            const withoutHash = url.replace(/#.*$/, '');
            return (ignoreQueryParameters ? withoutHash.replace(/\?.*$/, '') : withoutHash).replace(/\/$/, '');
          };

          /**
           * Links of the page's current document, with that document's token (see
           * scrapePageContent), read together so they can be matched to a capture.
           */
          const extractLinksFromPage = async (page: Page): Promise<{ links: string[]; documentToken: string | null }> => {
            try {
              await page.waitForLoadState(this.getNavigationWaitStrategy(), { timeout: 15000 }).catch(() => {});
              await new Promise(resolve => setTimeout(resolve, 1000));

              return await page.evaluate(() => {
                const w = window as any;
                if (!w.__maxunCrawlDocumentToken) w.__maxunCrawlDocumentToken = `${Date.now()}-${Math.random()}`;
                const links: string[] = [];
                const allAnchors = document.querySelectorAll('a');

                for (let i = 0; i < allAnchors.length; i++) {
                  const anchor = allAnchors[i] as HTMLAnchorElement;
                  const fullHref = anchor.href;

                  if (fullHref && (fullHref.startsWith('http://') || fullHref.startsWith('https://'))) {
                    links.push(fullHref);
                  }
                }

                return { links, documentToken: w.__maxunCrawlDocumentToken as string };
              });
            } catch (error: any) {
              this.log(`Link extraction failed: ${error.message}`, Level.WARN);
              return { links: [], documentToken: null };
            }
          };

          /**
           * A token that identifies the page's current document: set on its window the
           * first time it is asked for, so it survives pushState/replaceState and
           * fragment changes but not a navigation to another document.
           */
          const documentTokenOf = (page: Page): Promise<string | null> => page.evaluate(() => {
            const w = window as any;
            if (!w.__maxunCrawlDocumentToken) w.__maxunCrawlDocumentToken = `${Date.now()}-${Math.random()}`;
            return w.__maxunCrawlDocumentToken as string;
          }).catch(() => null);

          /**
           * Reads the page's content. `read` says which document it came from: its
           * token and URL as seen by the same evaluate that read the text/HTML, and
           * whether the raw HTML (read just before) came from that same document.
           */
          const scrapePageContent = async (page: Page, url: string) => {
            const tokenBeforeRawHtml = await documentTokenOf(page);
            const rawHtml = await this.captureRawHtmlIfRequested(page);
            const pageData = await page.evaluate(() => {
              const w = window as any;
              if (!w.__maxunCrawlDocumentToken) w.__maxunCrawlDocumentToken = `${Date.now()}-${Math.random()}`;
              const documentToken = w.__maxunCrawlDocumentToken as string;
              const documentHref = location.href;
              const getMeta = (name: string) => {
                const meta = document.querySelector(`meta[name="${name}"], meta[property="${name}"]`);
                return meta?.getAttribute('content') || '';
              };

              const getAllMeta = () => {
                const metadata: Record<string, string> = {};
                const metaTags = document.querySelectorAll('meta');
                metaTags.forEach(tag => {
                  const name = tag.getAttribute('name') || tag.getAttribute('property');
                  const content = tag.getAttribute('content');
                  if (name && content) {
                    metadata[name] = content;
                  }
                });
                return metadata;
              };

              const title = document.title || '';
              const bodyText = document.body?.innerText || '';

              const elementsWithMxId = document.querySelectorAll('[data-mx-id]');
              elementsWithMxId.forEach(el => el.removeAttribute('data-mx-id'));

              document.querySelectorAll("input[type='hidden']").forEach(el => el.remove());

              const html = document.documentElement.outerHTML;
              const links = Array.from(document.querySelectorAll('a')).map(a => a.href);
              const allMetadata = getAllMeta();

              return {
                documentToken,
                documentHref,
                title,
                description: getMeta('description'),
                text: bodyText,
                html: html,
                links: links,
                wordCount: bodyText.split(/\s+/).filter(w => w.length > 0).length,
                metadata: {
                  ...allMetadata,
                  title,
                  language: document.documentElement.lang || '',
                  favicon: (document.querySelector('link[rel="icon"], link[rel="shortcut icon"]') as HTMLLinkElement)?.href || '',
                  statusCode: 200
                }
              };
            });

            const read = {
              documentToken: pageData.documentToken,
              documentUrl: landedDocumentUrl(page, pageData.documentHref),
              consistent: tokenBeforeRawHtml !== null && tokenBeforeRawHtml === pageData.documentToken,
            };
            return { read, result: {
              metadata: {
                ...pageData.metadata,
                url: url,
                sourceURL: url
              } as Record<string, any>,
              html: pageData.html,
              ...(rawHtml !== undefined ? { rawHtml } : {}),
              text: pageData.text,
              links: pageData.links,
              wordCount: pageData.wordCount,
              // The setting this page was scraped with, for the markdown
              // conversion that runs after the run (results of several crawl
              // actions are combined). Removed from the output there.
              onlyMainContent: crawlScrapeOptions.onlyMainContent !== false,
              scrapedAt: new Date().toISOString()
            } };
          };

          const reservations = new UrlReservations();
          const crawlResults: any[] = [];

          interface CrawlQueueItem {
            url: string;
            depth: number;
          }

          const crawlQueue: CrawlQueueItem[] = [];

          // Queues a discovered URL unless its key (normalizeUrl) was seen. Links to
          // other origins are only checked against their robots.txt when visited, so
          // with ignoreQueryParameters their key stays open to other query variants
          // until one of them passes that check (see UrlReservations).
          const enqueueDiscovered = (url: string, depth: number): boolean => {
            const tentative = ignoreQueryParameters && !!crawlConfig.respectRobots && !isBaseOrigin(url);
            const item = { url, depth };
            if (!reservations.admit(normalizeUrl(url), url.replace(/#.*$/, ''), item, tentative)) return false;
            crawlQueue.push(item);
            return true;
          };

          enqueueDiscovered(baseUrl, 0);

          this.log(`Starting breadth-first crawl with maxDepth: ${crawlConfig.maxDepth}, limit: ${crawlConfig.limit}`, Level.LOG);

          if (crawlConfig.useSitemap) {
            this.log('Fetching sitemap URLs...', Level.LOG);
            try {
              const sitemapUrl = `${parsedBase.protocol}//${parsedBase.host}/sitemap.xml`;

              const sitemapUrls = await page.evaluate((url) => {
                return new Promise<string[]>((resolve) => {
                  const xhr = new XMLHttpRequest();
                  xhr.open('GET', url, true);
                  xhr.onload = function() {
                    if (xhr.status === 200) {
                      const text = xhr.responseText;
                      const locMatches = text.match(/<loc>(.*?)<\/loc>/g) || [];
                      const urls = locMatches.map(match => match.replace(/<\/?loc>/g, ''));
                      resolve(urls);
                    } else {
                      resolve([]);
                    }
                  };
                  xhr.onerror = function() {
                    resolve([]);
                  };
                  xhr.send();
                });
              }, sitemapUrl);

              if (sitemapUrls.length > 0) {
                const nestedSitemaps = sitemapUrls.filter(url =>
                  url.endsWith('/sitemap') || url.endsWith('sitemap.xml') || url.includes('/sitemap/')
                );
                const regularUrls = sitemapUrls.filter(url =>
                  !url.endsWith('/sitemap') && !url.endsWith('sitemap.xml') && !url.includes('/sitemap/')
                );

                for (const sitemapPageUrl of regularUrls) {
                  if (isUrlAllowedByConfig(sitemapPageUrl) && isUrlAllowedByRobots(sitemapPageUrl)) {
                    enqueueDiscovered(sitemapPageUrl, 1);
                  }
                }

                this.log(`Found ${regularUrls.length} regular URLs from main sitemap`, Level.LOG);

                for (const nestedUrl of nestedSitemaps.slice(0, 10)) {
                  try {
                    this.log(`Fetching nested sitemap: ${nestedUrl}`, Level.LOG);
                    const nestedUrls = await page.evaluate((url) => {
                      return new Promise<string[]>((resolve) => {
                        const xhr = new XMLHttpRequest();
                        xhr.open('GET', url, true);
                        xhr.onload = function() {
                          if (xhr.status === 200) {
                            const text = xhr.responseText;
                            const locMatches = text.match(/<loc>(.*?)<\/loc>/g) || [];
                            const urls = locMatches.map(match => match.replace(/<\/?loc>/g, ''));
                            resolve(urls);
                          } else {
                            resolve([]);
                          }
                        };
                        xhr.onerror = function() {
                          resolve([]);
                        };
                        xhr.send();
                      });
                    }, nestedUrl);

                    for (const nestedPageUrl of nestedUrls) {
                      if (isUrlAllowedByConfig(nestedPageUrl) && isUrlAllowedByRobots(nestedPageUrl)) {
                        enqueueDiscovered(nestedPageUrl, 1);
                      }
                    }

                    this.log(`Found ${nestedUrls.length} URLs from nested sitemap ${nestedUrl}`, Level.LOG);
                  } catch (error: any) {
                    this.log(`Failed to fetch nested sitemap ${nestedUrl}: ${error.message}`, Level.WARN);
                  }
                }

                this.log(`Total URLs queued from sitemaps: ${crawlQueue.length - 1}`, Level.LOG);
              } else {
                this.log('No URLs found in sitemap or sitemap not available', Level.WARN);
              }
            } catch (error: any) {
              this.log(`Sitemap fetch failed: ${error.message}`, Level.WARN);
            }
          }

          let processedCount = 0;

          const crawlActionType = "crawl";
          const crawlActionName = "Crawl Results";

          if (!this.serializableDataByType[crawlActionType]) {
            this.serializableDataByType[crawlActionType] = {};
          }

          // Persists the crawl progress captured so far. Called after every page (success or
          // failure) so a killed/timed-out/aborted run never loses pages already scraped —
          // previously this only ran once, after the whole while-loop finished.
          const persistCrawlProgress = async () => {
            this.serializableDataByType[crawlActionType][crawlActionName] = crawlResults;

            await this.options.serializableCallback({
              scrapeList: this.serializableDataByType['scrapeList'] || {},
              scrapeSchema: this.serializableDataByType['scrapeSchema'] || {},
              crawl: this.serializableDataByType['crawl'] || {},
              search: this.serializableDataByType['search'] || {}
            });
          };

          const concurrency = clampPageConcurrency(crawlConfig.concurrency);
          const limit = Math.max(0, Math.floor(Number(crawlConfig.limit) || 0));

          // robots.txt of origins other than the start page's, fetched once per origin.
          // Read in a page of its own, so a worker's page keeps the document it loaded,
          // and through the browser (not context.request, which bypasses the context's
          // routes) so the navigation guard applies to it like to any page. A file
          // served with `Content-Disposition: attachment` turns the navigation into a
          // download; its content is then read from the download. Every step has a
          // deadline (a body or download that stalls counts as unreachable), and the
          // whole lookup has one more as a backstop, so a lookup always settles.
          const ROBOTS_STEP_TIMEOUT_MS = 10000;
          const ROBOTS_LOOKUP_TIMEOUT_MS = 45000;
          const readRobotsDownload = async (file: Download): Promise<string> => {
            const stream = await file.createReadStream();
            if (!stream) return '';
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of stream) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              chunks.push(buf);
              size += buf.length;
              if (size >= 500 * 1024) break; // only the first 500 KiB are parsed
            }
            return Buffer.concat(chunks).toString('utf8');
          };
          const fetchRobotsPolicy = async (
            origin: string,
            workerPage: Page,
            onPage: (robotsPage: Page) => void,
          ): Promise<RobotsPolicy> => {
            const robotsPage = await workerPage.context().newPage();
            onPage(robotsPage);
            try {
              // Status of the last main-frame navigation response (after redirects).
              const seen = { status: null as number | null, error: null as any };
              robotsPage.on('response', (response) => {
                try {
                  if (response.request().isNavigationRequest() && response.frame() === robotsPage.mainFrame()) {
                    seen.status = response.status();
                  }
                } catch { /* detached frame */ }
              });
              const download = robotsPage.waitForEvent('download', { timeout: ROBOTS_STEP_TIMEOUT_MS }).catch(() => null);
              const response = await robotsPage.goto(`${origin}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: ROBOTS_STEP_TIMEOUT_MS })
                .catch((error) => { seen.error = error; return null; });
              if (response) {
                const status = response.status();
                if (status < 200 || status >= 300) return robotsPolicyFromResponse(status, '');
                const body = await withDeadline(response.text().catch(() => null), ROBOTS_STEP_TIMEOUT_MS, () => null);
                return body === null ? { status: 'unreachable' } : robotsPolicyFromResponse(status, body);
              }
              if (seen.error && /Download is starting/i.test(String(seen.error.message || ''))) {
                const file = await download;
                if (file) {
                  try {
                    const status = seen.status ?? 200;
                    if (status < 200 || status >= 300) return robotsPolicyFromResponse(status, '');
                    // The stream is only handed out once the download completes: a server
                    // that stops sending would otherwise keep this pending forever.
                    const body = await withDeadline(readRobotsDownload(file).catch(() => null), ROBOTS_STEP_TIMEOUT_MS, () => {
                      file.cancel().catch(() => {});
                      return null;
                    });
                    return body === null ? { status: 'unreachable' } : robotsPolicyFromResponse(status, body);
                  } finally {
                    file.delete().catch(() => {});
                  }
                }
              }
              // Network error, timeout or a request blocked by the navigation guard.
              return { status: 'unreachable' };
            } finally {
              await robotsPage.close().catch(() => {});
            }
          };
          const robotsByOrigin = new Map<string, Promise<RobotsPolicy>>();
          const robotsPolicyFor = (origin: string, workerPage: Page): Promise<RobotsPolicy> => {
            if (origin === parsedBase.origin) return Promise.resolve({ status: 'rules', rules: robotRules });
            let pending = robotsByOrigin.get(origin);
            if (!pending) {
              let robotsPage: Page | null = null;
              pending = withDeadline(
                fetchRobotsPolicy(origin, workerPage, (p) => { robotsPage = p; }).catch((): RobotsPolicy => ({ status: 'unreachable' })),
                ROBOTS_LOOKUP_TIMEOUT_MS,
                (): RobotsPolicy => {
                  (robotsPage as Page | null)?.close().catch(() => {});
                  return { status: 'unreachable' };
                },
              );
              robotsByOrigin.set(origin, pending);
            }
            return pending;
          };

          // Crawl-delay is enforced per host, at navigation time: a navigation to a host
          // starts only once its delay has passed since the previous one to that host
          // started, however many workers run. The first request to a host is not delayed.
          const hostThrottle = new HostThrottle();

          // Results are stored by dispatch (breadth-first queue) order, not completion
          // order, so the output is stable whatever the concurrency. Only the settled
          // prefix (up to the first slot still in flight) is published: the consumer
          // persists each snapshot as an append-only delta, so a page must never be
          // emitted ahead of an earlier, still-running slot.
          const SKIPPED_SLOT = Symbol('skipped');
          const resultSlots: any[] = [];
          const flushResults = () => {
            crawlResults.length = 0;
            for (const r of resultSlots) {
              if (r === undefined) break;
              if (r !== SKIPPED_SLOT) crawlResults.push(r);
            }
          };
          let persistChain: Promise<void> = Promise.resolve();
          const persistOrdered = () => {
            persistChain = persistChain.then(async () => {
              flushResults();
              await persistCrawlProgress();
            }).catch(() => {});
            return persistChain;
          };

          /**
           * Crawls one page into `resultSlots[slot]`. 'disallowed': robots.txt refuses
           * the URL (another query variant may be tried); 'skipped': not visited for
           * another reason (unreachable robots.txt, abort). Neither uses up the slot.
           */
          type CrawlOutcome = 'done' | 'disallowed' | 'skipped';
          /**
           * Keys an attempt reserved for URLs other than the requested one, the key
           * its result was stored under, and queued entries it took over (by key).
           */
          interface CrawlAttemptState {
            owned: string[];
            storedKey: string | null;
            takenOver: Map<string, CrawlQueueItem>;
          }
          const crawlOne = async (workerPage: Page, url: string, depth: number, slot: number): Promise<CrawlOutcome> => {
            const attempt: CrawlAttemptState = { owned: [], storedKey: null, takenOver: new Map() };
            try {
              return await crawlAttempt(workerPage, url, depth, slot, attempt);
            } finally {
              for (const key of attempt.owned) if (key !== attempt.storedKey) releaseOwned(key, attempt);
              // Stored under a URL other than the requested one: that key is done too.
              if (attempt.storedKey !== null && attempt.storedKey !== normalizeUrl(url)) {
                reservations.settle(attempt.storedKey);
              }
            }
          };
          // Gives back a key reserved for a moved-to document. If query variants of it
          // were queued meanwhile, the next one is queued for crawling instead.
          const releaseOwned = (key: string, attempt: CrawlAttemptState) => {
            const takenOver = attempt.takenOver.get(key);
            if (takenOver) {
              // A queued entry this attempt took over goes back to the queue.
              attempt.takenOver.delete(key);
              insertByDepth(crawlQueue, takenOver);
              notify();
              return;
            }
            const next = reservations.release(key);
            if (next) {
              insertByDepth(crawlQueue, next);
              notify();
            }
          };
          const crawlAttempt = async (
            workerPage: Page, url: string, depth: number, slot: number,
            attempt: CrawlAttemptState,
          ): Promise<CrawlOutcome> => {
            this.log(`[${slot + 1}/${limit}] Crawling (depth ${depth}): ${url}`, Level.LOG);
            try {
              let delayMs = crawlConfig.respectRobots ? robotRules.crawlDelay : null;
              if (crawlConfig.respectRobots && !isBaseOrigin(url)) {
                const origin = new URL(url).origin;
                const policy = await robotsPolicyFor(origin, workerPage);
                if (this.isAborted) return 'skipped';
                if (policy.status === 'unreachable') {
                  // RFC 9309 §2.3.1.4: an unreachable robots.txt means complete disallow.
                  this.log(`Skipping ${url}: ${origin}/robots.txt is unreachable`, Level.LOG);
                  return 'skipped';
                }
                if (!isAllowedByRobotsPolicy(policy, url)) {
                  this.log(`Skipping ${url}: disallowed by ${origin}/robots.txt`, Level.LOG);
                  return 'disallowed';
                }
                delayMs = robotsPolicyCrawlDelay(policy);
              }
              const host = new URL(url).host;
              // Request options for this page: cookies without a domain go to its
              // host; the worker page's header route keeps the crawl's scope.
              if (crawlScrapeOptions.cookies && !crawlScrapeOptions.cookies.every(c => c.domain)) {
                await this.addScrapeCookies(page, crawlScrapeOptions, url);
              }
              workerRoutes.get(workerPage)?.setHeaderScope(crawlHeaderScope);
              // goto is called inside the throttle's grant, so the recorded start is the
              // navigation's actual start.
              const navigation = await hostThrottle.run(host, delayMs, () => this.isAborted,
                () => workerPage.goto(url, {
                  waitUntil: this.getNavigationWaitStrategy(),
                  timeout: crawlScrapeOptions.timeout ?? 30000
                }),
                (ms) => this.log(`Applying crawl delay for ${host}: ${ms}ms`, Level.LOG));
              if (!navigation.started) return 'skipped';
              await navigation.value.catch((err) => {
                throw new Error(`Navigation failed: ${err.message}`);
              });

              // Admission of the document the page actually shows. Wherever it ended up,
              // by a redirect or by a client-side move (scripted navigation, pushState,
              // replaceState) before or while it is captured, its URL (fragment ignored)
              // goes through the same checks as a discovered link: the crawl's filters
              // and scope (isUrlAllowedByConfig), robots.txt when respected, and the
              // reservations, so it is not stored twice. Any key reserved here for a URL
              // other than the requested one belongs to this attempt (`attempt.owned`)
              // and is released unless the result is stored under it.
              // robots.txt files are read in a separate page, so this page keeps its
              // document while a policy is looked up.
              // A document fulfilled from a header-scoped redirect chain keeps the
              // requested URL in the browser: it counts as the URL the chain ended on.
              const documentUrl = () => landedDocumentUrl(workerPage, workerPage.url());
              const ownKey = normalizeUrl(url);
              let admittedUrl = url.replace(/#.*$/, '');
              let admittedKey = ownKey;
              const admitCurrentDocument = async (): Promise<CrawlOutcome | null> => {
                for (let step = 0; documentUrl() !== admittedUrl; step++) {
                  if (step >= 5) {
                    this.log(`Skipping ${url}: the page kept navigating (now at ${workerPage.url()})`, Level.LOG);
                    return 'skipped';
                  }
                  const target = documentUrl();
                  let origin: string | null = null;
                  try { origin = new URL(target).origin; } catch { /* unparsable */ }
                  if (!origin || origin === 'null') {
                    this.log(`Skipping ${url}: the page left for ${target}`, Level.LOG);
                    return 'skipped';
                  }
                  if (!isUrlAllowedByConfig(target)) {
                    this.log(`Skipping ${url}: landed on ${target}, excluded by the crawl's settings`, Level.LOG);
                    return 'skipped';
                  }
                  if (crawlConfig.respectRobots) {
                    const policy = await robotsPolicyFor(origin, workerPage);
                    if (this.isAborted) return 'skipped';
                    // The page may have moved during the lookup: decide on where it is now.
                    if (documentUrl() !== target) continue;
                    if (!isAllowedByRobotsPolicy(policy, target)) {
                      const why = policy.status === 'unreachable' ? 'unreachable' : 'disallowing';
                      this.log(`Skipping ${url}: landed on ${target}, ${origin}/robots.txt is ${why}`, Level.LOG);
                      return policy.status === 'unreachable' ? 'skipped' : 'disallowed';
                    }
                  }
                  const key = normalizeUrl(target);
                  if (key !== admittedKey) {
                    if (key !== ownKey && !attempt.owned.includes(key)) {
                      if (!reservations.admit(key, target, { url: target, depth }, false)) {
                        // Queued but not started at the same or a greater depth: this attempt
                        // takes the entry over (so links are followed from the shallower
                        // depth) and puts it back if it does not store the page after all.
                        const queuedAt = crawlQueue.findIndex((item) => normalizeUrl(item.url) === key);
                        if (queuedAt === -1 || crawlQueue[queuedAt].depth < depth) {
                          this.log(`Skipping ${url}: landed on ${target}, already queued or crawled`, Level.LOG);
                          return 'skipped';
                        }
                        attempt.takenOver.set(key, crawlQueue.splice(queuedAt, 1)[0]);
                      }
                      attempt.owned.push(key);
                    }
                    // Keys of documents left behind are not needed any more.
                    for (const k of attempt.owned.filter((k) => k !== key)) releaseOwned(k, attempt);
                    attempt.owned = attempt.owned.filter((k) => k === key);
                  }
                  admittedKey = key;
                  admittedUrl = target;
                }
                return this.isAborted ? 'skipped' : null;
              };

              let refused = await admitCurrentDocument();
              if (refused) return refused;

              await this.waitForPageReadyWithOptions(workerPage, currentWorkflow || [], crawlScrapeOptions);
              await this.dismissOverlays(workerPage);

              // The content is attributed to the document it was read from: the read
              // returns that document's token and URL from the same evaluate. If the page
              // moved between the admission check and the read (or the raw HTML and the
              // text came from different documents), the new URL is admitted and the
              // content read again, a bounded number of times.
              let captured: Awaited<ReturnType<typeof scrapePageContent>> | null = null;
              for (let read = 0; read < 3 && !captured; read++) {
                refused = await admitCurrentDocument();
                if (refused) return refused;
                const attemptRead = await scrapePageContent(workerPage, url);
                if (attemptRead.read.consistent && attemptRead.read.documentUrl === admittedUrl) {
                  captured = attemptRead;
                }
              }
              if (!captured) {
                this.log(`Skipping ${url}: the page kept changing while its content was read`, Level.LOG);
                return 'skipped';
              }
              const pageResult = captured.result;
              const readToken = captured.read.documentToken;
              pageResult.html = await this.filterPageHtml(workerPage, crawlScrapeOptions, pageResult.html);
              pageResult.metadata.depth = depth;
              // Labelled with the URL the content was read from (admitted above), also
              // after a plain redirect; later movement of the page does not relabel it.
              if (admittedUrl !== url.replace(/#.*$/, '')) {
                pageResult.metadata.url = admittedUrl;
                pageResult.metadata.sourceURL = admittedUrl;
              }

              // Screenshots are taken here instead of 2N after every crawl (#1105). They
              // are kept only if the page still shows the document the content came from.
              const screenshots = await this.captureScreenshotsForCurrentPage(workerPage, 'crawl', slot + 1);
              if (Object.keys(screenshots).length > 0) {
                if ((await documentTokenOf(workerPage)) === readToken) {
                  Object.assign(pageResult, screenshots);
                } else {
                  this.log(`Not attaching screenshots of ${url}: the page left the captured document`, Level.WARN);
                }
              }
              attempt.storedKey = admittedKey;
              resultSlots[slot] = pageResult;
              // Persist after the screenshot keys are attached, so the delta already
              // includes screenshotVisible/screenshotFullpage for this page.
              await persistOrdered();

              this.log(`✓ Scraped ${url} (${pageResult.wordCount} words, depth ${depth})`, Level.LOG);

              if (crawlConfig.followLinks && depth < crawlConfig.maxDepth) {
                // Links of the captured document: read again after the page settles (as
                // before), unless the page has left that document by then.
                const extracted = await extractLinksFromPage(workerPage);
                const newLinks = extracted.documentToken === readToken
                  ? extracted.links
                  : (pageResult.links as string[]).filter((l) => /^https?:\/\//.test(l));
                let addedCount = 0;

                for (const link of newLinks) {
                  if (isUrlAllowedByConfig(link) && isUrlAllowedByRobots(link) && enqueueDiscovered(link, depth + 1)) {
                    addedCount++;
                  }
                }

                if (addedCount > 0) {
                  this.log(`Added ${addedCount} new URLs to queue at depth ${depth + 1}`, Level.LOG);
                  notify();
                }
              }
            } catch (error: any) {
              this.log(`Failed to crawl ${url}: ${error.message}`, Level.WARN);
              resultSlots[slot] = {
                metadata: {
                  url: url,
                  sourceURL: url,
                  depth: depth
                },
                error: error.message,
                scrapedAt: new Date().toISOString()
              };
              await persistOrdered();
            }
            return 'done';
          };

          // Bounded parallelism: workers share the queue and visited set. A page is
          // claimed (slot reserved) before it is visited, so exactly `limit` pages are
          // processed at most. A worker that finds the queue empty waits while others
          // are still running, since they may discover more links.
          let claimed = 0;
          let nextSlot = 0;
          let inFlight = 0;
          const inFlightByDepth = new Map<number, number>();
          let wake: (() => void) | null = null;
          const notify = () => { const w = wake; wake = null; if (w) w(); };
          const extraPages: Page[] = [];

          const worker = async (workerPage: Page) => {
            while (true) {
              if (this.isAborted) {
                this.log('Workflow aborted during crawl', Level.WARN);
                return;
              }
              if (claimed >= limit) return;
              // Depth barrier: the queue is breadth-first, so the head is only dispatched
              // once no shallower page is still in flight. Otherwise a deeper page could
              // claim a URL (reservations) that a slower shallower page would reach at a
              // smaller depth, leaving it unable to expand within maxDepth.
              const headBlocked = crawlQueue.length > 0 &&
                [...inFlightByDepth].some(([d, n]) => n > 0 && d < crawlQueue[0].depth);
              if (crawlQueue.length === 0 || headBlocked) {
                if (inFlight === 0) return;
                await new Promise<void>(resolve => {
                  const prev = wake;
                  wake = () => { if (prev) prev(); resolve(); };
                });
                continue;
              }
              const { url, depth } = crawlQueue.shift()!;
              const slot = nextSlot++;
              claimed++;
              inFlight++;
              inFlightByDepth.set(depth, (inFlightByDepth.get(depth) || 0) + 1);
              processedCount++;
              try {
                let outcome: CrawlOutcome;
                try {
                  outcome = await crawlOne(workerPage, url, depth, slot);
                } catch {
                  outcome = 'skipped';
                }
                const key = normalizeUrl(url);
                if (outcome === 'done') {
                  reservations.settle(key);
                } else {
                  claimed--;
                  resultSlots[slot] = SKIPPED_SLOT;
                  persistOrdered();
                  // robots.txt refused this query variant: try the next one seen.
                  const next = outcome === 'disallowed' ? reservations.nextAlternate(key) : undefined;
                  if (next) insertByDepth(crawlQueue, next);
                  else if (outcome === 'skipped') reservations.settle(key);
                }
              } finally {
                inFlight--;
                inFlightByDepth.set(depth, inFlightByDepth.get(depth)! - 1);
                notify();
              }
            }
          };

          try {
            const workerCount = Math.max(1, Math.min(concurrency, limit || 1));
            const workerPages: Page[] = [page];
            for (let i = 1; i < workerCount; i++) {
              try {
                const extra = await page.context().newPage();
                extraPages.push(extra);
                workerPages.push(extra);
                // Custom headers / ad blocking on this page too (closed with it).
                const route = await this.installRequestOptionsRoute(extra, crawlScrapeOptions, '');
                route.setHeaderScope(crawlHeaderScope);
                workerRoutes.set(extra, { setHeaderScope: route.setHeaderScope, landedUrl: route.landedUrl });
              } catch (error: any) {
                this.log(`Could not open an extra crawl page: ${error.message}`, Level.WARN);
                break;
              }
            }
            this.log(`Crawling with concurrency ${workerPages.length}`, Level.LOG);
            await Promise.all(workerPages.map(p => worker(p)));
          } finally {
            await Promise.all(extraPages.map(p => p.close().catch(() => {})));
          }

          await persistChain;
          flushResults();

          this.log(`Crawl completed: ${crawlResults.length} pages scraped (${processedCount} URLs processed, ${reservations.size} URLs discovered)`, Level.LOG);

          await persistCrawlProgress();

        } catch (error: any) {
          this.log(`Crawl action failed: ${error.message}`, Level.ERROR);
          throw new Error(`Crawl execution error: ${error.message}`);
        } finally {
          await restoreCrawlOptions();
        }
      },

      search: async (searchConfig: {
        query: string;
        limit: number;
        provider?: 'duckduckgo';
        filters?: {
          timeRange?: 'day' | 'week' | 'month' | 'year';
        };
        mode: 'discover' | 'scrape';
        scrapeOptions?: PageScrapeOptions;
      }) => {
        if (this.isAborted) {
          this.log('Workflow aborted, stopping search', Level.WARN);
          return;
        }

        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('search');
        }

        searchConfig.provider = 'duckduckgo';

        this.log(`Performing DuckDuckGo search for: ${searchConfig.query}`, Level.LOG);

        try {
          let searchUrl = `https://duckduckgo.com/?q=${encodeURIComponent(searchConfig.query)}`;

          if (searchConfig.filters?.timeRange) {
            const timeMap: Record<string, string> = {
              'day': 'd',
              'week': 'w',
              'month': 'm',
              'year': 'y'
            };
            searchUrl += `&df=${timeMap[searchConfig.filters.timeRange]}`;
          }

          const initialDelay = 500 + Math.random() * 1000;
          await new Promise(resolve => setTimeout(resolve, initialDelay));

          await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

          await page.waitForLoadState(this.getNavigationWaitStrategy(), { timeout: 15000 }).catch(() => {
            this.log('Load state timeout, continuing anyway', Level.WARN);
          });

          const pageLoadDelay = 2000 + Math.random() * 1500;
          await new Promise(resolve => setTimeout(resolve, pageLoadDelay));

          let searchResults: any[] = [];
          let retryCount = 0;
          const maxRetries = 2;

          while (searchResults.length === 0 && retryCount <= maxRetries) {
            if (retryCount > 0) {
              this.log(`Retry attempt ${retryCount}/${maxRetries} for DuckDuckGo search...`, Level.LOG);
              const retryDelay = 1000 * Math.pow(2, retryCount) + Math.random() * 1000;
              await new Promise(resolve => setTimeout(resolve, retryDelay));
            }

            this.log('Attempting to extract DuckDuckGo search results...', Level.LOG);

            await page.waitForSelector('[data-testid="result"], .result', { timeout: 5000 }).catch(() => {
              this.log('DuckDuckGo results not found on initial wait', Level.WARN);
            });

            let currentResultCount = 0;
            const maxLoadAttempts = Math.ceil(searchConfig.limit / 10) * 2;
            let loadAttempts = 0;
            let noNewResultsCount = 0;

            while (currentResultCount < searchConfig.limit && loadAttempts < maxLoadAttempts && noNewResultsCount < 3) {
              const previousCount = currentResultCount;

              currentResultCount = await page.evaluate(() => {
                const selectors = [
                  '[data-testid="result"]',
                  'article[data-testid="result"]',
                  'li[data-layout="organic"]',
                  '.result',
                  'article[data-testid]'
                ];

                for (const selector of selectors) {
                  const elements = document.querySelectorAll(selector);
                  if (elements.length > 0) {
                    return elements.length;
                  }
                }
                return 0;
              });

              if (currentResultCount >= searchConfig.limit) {
                this.log(`Reached desired result count: ${currentResultCount}`, Level.LOG);
                break;
              }

              if (currentResultCount === previousCount) {
                noNewResultsCount++;
                this.log(`No new results after load more (attempt ${noNewResultsCount}/3)`, Level.WARN);
                if (noNewResultsCount >= 3) break;
              } else {
                noNewResultsCount = 0;
                this.log(`Current results count: ${currentResultCount}/${searchConfig.limit}`, Level.LOG);
              }

              await page.evaluate(() => {
                window.scrollTo(0, document.body.scrollHeight);
              });

              await new Promise(resolve => setTimeout(resolve, 800));

              const loadMoreClicked = await page.evaluate(() => {
                const selectors = [
                  '#more-results',
                  'button:has-text("More results")',
                  'button:has-text("more results")',
                  'button[id*="more"]',
                  'button:has-text("Load more")'
                ];

                for (const selector of selectors) {
                  try {
                    const button = document.querySelector(selector) as HTMLButtonElement;
                    if (button && button.offsetParent !== null) {
                      button.click();
                      console.log(`Clicked load more button with selector: ${selector}`);
                      return true;
                    }
                  } catch (e) {
                    continue;
                  }
                }
                return false;
              });

              if (loadMoreClicked) {
                this.log('Clicked "More results" button', Level.LOG);
                await new Promise(resolve => setTimeout(resolve, 1500 + Math.random() * 1000));
              } else {
                this.log('No "More results" button found, results may be limited', Level.WARN);
                break;
              }

              loadAttempts++;
            }

            this.log(`Finished pagination. Total results available: ${currentResultCount}`, Level.LOG);

            searchResults = await page.evaluate((limit: number) => {
              const results: any[] = [];

              const cleanDescription = (text: string): string => {
                if (!text) return '';
                let cleaned = text.replace(/^\d+\s+(second|minute|hour|day|week|month|year)s?\s+ago\s*/i, '');
                cleaned = cleaned.replace(/^[A-Z][a-z]{2}\s+\d{1,2},?\s+\d{4}\s*[—\-]\s*/i, '');
                cleaned = cleaned.replace(/^\d{4}-\d{2}-\d{2}\s*[—\-]\s*/i, '');
                cleaned = cleaned.trim().replace(/\s+/g, ' ');
                return cleaned;
              };

              const selectors = [
                '[data-testid="result"]',
                'article[data-testid="result"]',
                'li[data-layout="organic"]',
                '.result',
                'article[data-testid]'
              ];
              let allElements: Element[] = [];

              for (const selector of selectors) {
                const elements = Array.from(document.querySelectorAll(selector));
                if (elements.length > 0) {
                  console.log(`Found ${elements.length} DDG elements with: ${selector}`);
                  allElements = elements;
                  break;
                }
              }

              for (let i = 0; i < Math.min(allElements.length, limit); i++) {
                const element = allElements[i];

                const titleEl = element.querySelector('h2, [data-testid="result-title-a"], h3, [data-testid="result-title"]');

                let linkEl = titleEl?.querySelector('a[href]') as HTMLAnchorElement;
                if (!linkEl) {
                  linkEl = element.querySelector('a[href]') as HTMLAnchorElement;
                }

                if (!linkEl || !linkEl.href) continue;

                let actualUrl = linkEl.href;

                if (actualUrl.includes('uddg=')) {
                  try {
                    const urlParams = new URLSearchParams(actualUrl.split('?')[1]);
                    const uddgUrl = urlParams.get('uddg');
                    if (uddgUrl) {
                      actualUrl = decodeURIComponent(uddgUrl);
                    }
                  } catch (e) {
                    console.log('Failed to parse uddg parameter:', e);
                  }
                }

                if (actualUrl.includes('duckduckgo.com')) {
                  console.log(`Skipping DDG internal URL: ${actualUrl}`);
                  continue;
                }

                const descEl = element.querySelector('[data-result="snippet"], .result__snippet, [data-testid="result-snippet"]');

                if (titleEl && titleEl.textContent && actualUrl) {
                  const rawDescription = (descEl?.textContent || '').trim();
                  const cleanedDescription = cleanDescription(rawDescription);

                  results.push({
                    url: actualUrl,
                    title: titleEl.textContent.trim(),
                    description: cleanedDescription,
                    position: results.length + 1
                  });
                }
              }

              console.log(`Extracted ${results.length} DuckDuckGo search results`);
              return results;
            }, searchConfig.limit);

            if (searchResults.length === 0) {
              this.log(`No DuckDuckGo results found (attempt ${retryCount + 1}/${maxRetries + 1})`, Level.WARN);
              retryCount++;
            } else {
              this.log(`Successfully extracted ${searchResults.length} results`, Level.LOG);
              break;
            }
          }

          this.log(`Search found ${searchResults.length} results`, Level.LOG);

          if (searchConfig.mode === 'discover') {
            const actionType = "search";
            const actionName = "Search Results";

            if (!this.serializableDataByType[actionType]) {
              this.serializableDataByType[actionType] = {};
            }
            if (!this.serializableDataByType[actionType][actionName]) {
              this.serializableDataByType[actionType][actionName] = {};
            }

            const searchData = {
              query: searchConfig.query,
              provider: searchConfig.provider,
              filters: searchConfig.filters || {},
              resultsCount: searchResults.length,
              results: searchResults,
              searchedAt: new Date().toISOString()
            };

            this.serializableDataByType[actionType][actionName] = searchData;

            await this.options.serializableCallback({
              scrapeList: this.serializableDataByType['scrapeList'] || {},
              scrapeSchema: this.serializableDataByType['scrapeSchema'] || {},
              crawl: this.serializableDataByType['crawl'] || {},
              search: this.serializableDataByType['search'] || {}
            });

            this.log(`Search completed in discover mode with ${searchResults.length} results`, Level.LOG);
            return;
          }

          this.log(`Starting to scrape content from ${searchResults.length} search results...`, Level.LOG);
          const scrapedResults: any[] = [];

          const searchActionType = "search";
          const searchActionName = "Search Results";

          if (!this.serializableDataByType[searchActionType]) {
            this.serializableDataByType[searchActionType] = {};
          }

          // Persists the search-scrape progress captured so far. Called after every result page
          // (success or failure) so a killed/timed-out/aborted run never loses pages already
          // scraped — previously this only ran once, after the whole for-loop finished.
          const persistSearchProgress = async () => {
            this.serializableDataByType[searchActionType][searchActionName] = {
              query: searchConfig.query,
              provider: searchConfig.provider,
              filters: searchConfig.filters || {},
              mode: searchConfig.mode,
              resultsCount: scrapedResults.length,
              results: scrapedResults,
              searchedAt: new Date().toISOString()
            };

            await this.options.serializableCallback({
              scrapeList: this.serializableDataByType['scrapeList'] || {},
              scrapeSchema: this.serializableDataByType['scrapeSchema'] || {},
              crawl: this.serializableDataByType['crawl'] || {},
              search: this.serializableDataByType['search'] || {}
            });
          };

          // Applied only now, after the search page itself has loaded, so custom
          // headers and cookies go to the result pages and not to the search engine.
          const searchScrapeOptions = normalizeScrapeOptions(searchConfig.scrapeOptions, false);
          const { restore: restoreSearchOptions, setHeaderScope: setSearchHeaderScope } = await this.applyScrapeOptionsToPage(
            page,
            { ...searchScrapeOptions, cookies: searchScrapeOptions.cookies?.filter(c => c.domain) },
            '',
          );

          try {
            for (let i = 0; i < searchResults.length; i++) {
              if (this.isAborted) {
                this.log('Workflow aborted during search scrape', Level.WARN);
                break;
              }

              const result = searchResults[i];
              try {
                this.log(`[${i + 1}/${searchResults.length}] Scraping: ${result.url}`, Level.LOG);

                await this.addScrapeCookies(page, { cookies: searchScrapeOptions.cookies?.filter(c => !c.domain) }, result.url);
                setSearchHeaderScope(result.url);

                await page.goto(result.url, {
                  waitUntil: this.getNavigationWaitStrategy(),
                  timeout: searchScrapeOptions.timeout ?? 30000
                }).catch((err) => {
                  throw new Error(`Navigation failed: ${err.message}`);
                });

                await this.waitForPageReadyWithOptions(page, currentWorkflow || [], searchScrapeOptions);
                await this.dismissOverlays(page);

                const rawHtml = await this.captureRawHtmlIfRequested(page);
                const pageData = await page.evaluate(() => {
                  const getMeta = (name: string) => {
                    const meta = document.querySelector(`meta[name="${name}"], meta[property="${name}"]`);
                    return meta?.getAttribute('content') || '';
                  };

                  const getAllMeta = () => {
                    const metadata: Record<string, string> = {};
                    const metaTags = document.querySelectorAll('meta');
                    metaTags.forEach(tag => {
                      const name = tag.getAttribute('name') || tag.getAttribute('property');
                      const content = tag.getAttribute('content');
                      if (name && content) {
                        metadata[name] = content;
                      }
                    });
                    return metadata;
                  };

                  const title = document.title || '';
                  const bodyText = document.body?.innerText || '';

                  const elementsWithMxId = document.querySelectorAll('[data-mx-id]');
                  elementsWithMxId.forEach(el => el.removeAttribute('data-mx-id'));

                  document.querySelectorAll("input[type='hidden']").forEach(el => el.remove());

                  const html = document.documentElement.outerHTML;
                  const links = Array.from(document.querySelectorAll('a')).map(a => a.href);
                  const allMetadata = getAllMeta();

                  return {
                    title,
                    description: getMeta('description'),
                    text: bodyText,
                    html: html,
                    links: links,
                    wordCount: bodyText.split(/\s+/).filter(w => w.length > 0).length,
                    metadata: {
                      ...allMetadata,
                      title,
                      language: document.documentElement.lang || '',
                      favicon: (document.querySelector('link[rel="icon"], link[rel="shortcut icon"]') as HTMLLinkElement)?.href || '',
                      statusCode: 200
                    }
                  };
                });

                const scrapedEntry = {
                  searchResult: {
                    query: searchConfig.query,
                    position: result.position,
                    searchTitle: result.title,
                    searchDescription: result.description,
                  },
                  metadata: {
                    ...pageData.metadata,
                    url: result.url,
                    sourceURL: result.url
                  },
                  html: await this.filterPageHtml(page, searchScrapeOptions, pageData.html),
                  ...(rawHtml !== undefined ? { rawHtml } : {}),
                  text: pageData.text,
                  links: pageData.links,
                  wordCount: pageData.wordCount,
                  // See crawl: consumed and removed by the markdown conversion.
                  onlyMainContent: searchScrapeOptions.onlyMainContent !== false,
                  scrapedAt: new Date().toISOString()
                };
                scrapedResults.push(scrapedEntry);

                // Screenshots are taken here instead of 2N after every crawl (#1105).
                Object.assign(
                  scrapedEntry,
                  await this.captureScreenshotsForCurrentPage(page, 'search', i + 1),
                );
                // Persist after the screenshot keys are attached, so the delta this call sends
                // already includes screenshotVisible/screenshotFullpage for this page instead of
                // silently dropping them (this per-page delta is never re-sent once persisted).
                await persistSearchProgress();

                this.log(`✓ Scraped ${result.url} (${pageData.wordCount} words)`, Level.LOG);

              } catch (error: any) {
                this.log(`Failed to scrape ${result.url}: ${error.message}`, Level.WARN);
                scrapedResults.push({
                  searchResult: {
                    query: searchConfig.query,
                    position: result.position,
                    searchTitle: result.title,
                    searchDescription: result.description,
                  },
                  url: result.url,
                  error: error.message,
                  scrapedAt: new Date().toISOString()
                });
                await persistSearchProgress();
              }
            }

          } finally {
            await restoreSearchOptions();
          }

          this.log(`Successfully scraped ${scrapedResults.length} search results`, Level.LOG);

          await persistSearchProgress();

        } catch (error: any) {
          this.log(`Search action failed: ${error.message}`, Level.ERROR);
          throw new Error(`Search execution error: ${error.message}`);
        }
      },

      flag: async () => new Promise((res) => {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType('flag');
        }

        this.emit('flag', page, res);
      }),
    };

    const executeAction = async (invokee: any, methodName: string, args: any) => {
      console.log("Executing action:", methodName, args);

      if (methodName === 'press' || methodName === 'type') {
        // Extract only the first two arguments for these methods
        const limitedArgs = Array.isArray(args) ? args.slice(0, 2) : [args];
        await (<any>invokee[methodName])(...limitedArgs);
        return;
      }

      if (!args || Array.isArray(args)) {
        await (<any>invokee[methodName])(...(args ?? []));
      } else {
        await (<any>invokee[methodName])(args);
      }
    };
    

    for (const step of steps) {
      if (this.isAborted) {
        this.log('Workflow aborted during step execution', Level.WARN);
        return;
      }

      this.log(`Launching ${String(step.action)}`, Level.LOG);

      let stepName: string | null = null;
      try {
        const debug = this.options.debugChannel;
        if (debug?.setActionType) {
          debug.setActionType(String(step.action));
        }

        stepName = (step as any)?.name || String(step.action);

        if (debug && typeof (debug as any).setActionName === "function") {
          (debug as any).setActionName(stepName);
        }
      } catch (err) {
        this.log(`Failed to set action name/type: ${(err as Error).message}`, Level.WARN);
      }

      if (step.action in wawActions) {
        // Engine actions that can move the main page (search, paginated
        // scrapeList, script, ...) make the recorded goto URL stale too.
        // scrapeList only navigates when it paginates.
        const firstArg = Array.isArray(step.args) ? step.args[0] : step.args;
        const nonNavigatingScrapeList = step.action === 'scrapeList' && !(firstArg as any)?.pagination;
        if (!PASSIVE_ENGINE_ACTIONS.has(String(step.action)) && !nonNavigatingScrapeList) this.lastGotoUrl.delete(page);
        // "Arrayifying" here should not be needed (TS + syntax checker - only arrays; but why not)
        const params = !step.args || Array.isArray(step.args) ? step.args : [step.args];
        if (step.action === 'screenshot') {
            await (wawActions.screenshot as any)(...(params ?? []), stepName ?? undefined);
          } else if (step.action === 'scrapeList' || step.action === 'scrapeSchema') {
            const actionName = (step as any).name || "";
            await wawActions[step.action as CustomFunctions](...(params ?? []), actionName);
          } else {
            await wawActions[step.action as CustomFunctions](...(params ?? []));
          }
      } else {
        if (this.options.debugChannel?.setActionType) {
          this.options.debugChannel.setActionType(String(step.action));
        }

        // Implements the dot notation for the "method name" in the workflow
        const levels = String(step.action).split('.');
        const methodName = levels[levels.length - 1];

        let invokee: any = page;
        for (const level of levels.splice(0, levels.length - 1)) {
          invokee = invokee[level];
        }

        // A later step that can navigate (click, press, ...) makes the recorded
        // goto URL stale; crawl must then seed from where the page actually is.
        if (!PASSIVE_PAGE_METHODS.has(methodName)) this.lastGotoUrl.delete(page);

        if (methodName === 'goto') {
          try {
            const gotoArgs = step.args || [];
            const url = gotoArgs[0];
            const existingOpts: Record<string, any> = (typeof gotoArgs[1] === 'object' && gotoArgs[1] !== null)
              ? { ...gotoArgs[1] }
              : {};

            const requestedWait = existingOpts.waitUntil;
            const remaining = (currentWorkflow || []).slice(0, -1);
            const needsDataSoon = this.blockNeedsVisualRender(steps) || this.remainingWorkflowNeedsVisualRender(remaining);

            if (!requestedWait || requestedWait === 'networkidle' || requestedWait === 'load') {
              existingOpts.waitUntil = 'domcontentloaded';
              this.log(
                `goto: navigation speed-optimized to 'domcontentloaded' + surgical-ready midground`,
                Level.LOG
              );
            }
            if (!existingOpts.timeout) existingOpts.timeout = 15000;

            if (typeof url === 'string') this.lastGotoUrl.set(page, url);
            try {
              await executeAction(invokee, methodName, [url, existingOpts]);
            } catch (gotoError: any) {
              const TRANSIENT_GOTO_ERROR_PATTERNS = [
                'ERR_NAME_NOT_RESOLVED',
                'ERR_CONNECTION_REFUSED',
                'ERR_CONNECTION_TIMED_OUT',
                'ERR_CONNECTION_CLOSED',
                'ERR_CONNECTION_RESET',
                'ERR_INTERNET_DISCONNECTED',
                'ERR_ADDRESS_UNREACHABLE',
                'ERR_PROXY_CONNECTION_FAILED',
                'ERR_TUNNEL_CONNECTION_FAILED',
                'ERR_NETWORK_CHANGED',
              ];
              const isTransient = TRANSIENT_GOTO_ERROR_PATTERNS.some(pattern => gotoError.message?.includes(pattern));
              if (isTransient) {
                this.log(`goto failed: ${gotoError.message} — retrying once after backoff`, Level.WARN);
                await new Promise(resolve => setTimeout(resolve, 1500));
                await executeAction(invokee, methodName, [url, existingOpts]);
              } else {
                throw gotoError;
              }
            }

            if (needsDataSoon) {
              await this.waitForPageReady(page, (currentWorkflow || []).slice(0, -1));
            }
          } catch (error: any) {
            this.log(`goto failed: ${error.message}`, Level.WARN);
          }
        } else if (methodName === 'waitForLoadState') {
          try {
            let args = step.args;
            if (!Array.isArray(args)) {
              args = [args];
            }

            const requestedState = args[0];
            const remaining = (currentWorkflow || []).slice(0, -1);
            const needsDataSoon = this.blockNeedsVisualRender(steps) || this.remainingWorkflowNeedsVisualRender(remaining);
            
            const optimalState = (requestedState === 'networkidle' || requestedState === 'load')
              ? 'domcontentloaded'
              : requestedState;

            this.log(
              `waitForLoadState: workflow requested '${requestedState}', using 'domcontentloaded' + surgical-ready midground`,
              Level.LOG
            );

            args = [optimalState, { timeout: 15000 }];
            await executeAction(invokee, methodName, args);
            
            if (needsDataSoon) {
              await this.waitForPageReady(page, (currentWorkflow || []).slice(0, -1));
            }
          } catch (error: any) {
            await executeAction(invokee, methodName, ['domcontentloaded', { timeout: 10000 }]);
            await this.waitForPageReady(page, (currentWorkflow || []).slice(0, -1));
          }
        } else if (methodName === 'click') {
          try {
            await executeAction(invokee, methodName, step.args);
          } catch (error: any) {
            try{
              const clickArgs = Array.isArray(step.args) ? step.args : [step.args];
              await executeAction(invokee, methodName, [clickArgs[0], { force: true }]);
            } catch (error: any) {
              this.log(`Click action failed: ${error.message}`, Level.WARN);
              continue;
            }
          }
        } else {
          try {
            await executeAction(invokee, methodName, step.args);
          } catch (error: any) {
            this.log(`Action ${methodName} failed: ${error.message}`, Level.ERROR);
            // Continue with next action instead of crashing
            continue;
          }
        }
      }

      await new Promise((res) => { setTimeout(res, 500); });
    }
  }

  private async handlePagination(page: Page, config: {
    listSelector: string,
    fields: any,
    limit?: number,
    pagination: any
  }, providedActionName: string = "") {
    if (this.isAborted) {
      this.log('Workflow aborted, stopping pagination', Level.WARN);
      return [];
    }

    const actionType = "scrapeList";
    let actionName = providedActionName || "";
    if (!actionName || actionName.trim() === "") {
      this.scrapeListCounter++;
      actionName = `List ${this.scrapeListCounter}`;
    }

    if (!this.serializableDataByType[actionType]) {
      this.serializableDataByType[actionType] = {};
    }
    if (!this.serializableDataByType[actionType][actionName]) {
      this.serializableDataByType[actionType][actionName] = [];
    }

    let allResults: Record<string, any>[] = [];
    let previousHeight = 0;
    let scrapedItems: Set<string> = new Set<string>();
    let visitedUrls: Set<string> = new Set<string>();
    let visitedSignatures: Set<string> = new Set<string>();
    
    const MAX_RETRIES = 3;
    const RETRY_DELAY = 1000;
    const MAX_UNCHANGED_RESULTS = 5;

    const debugLog = (message: string, ...args: any[]) => {
        console.log(`[Page ${visitedUrls.size}] [URL: ${page.url()}] ${message}`, ...args);
    };

    const scrapeCurrentPage = async () => {
        if (this.isAborted) {
          debugLog("Workflow aborted, stopping scrapeCurrentPage");
          return;
        }

        await this.waitForPageReady(page, [{
          action: 'scrapeList',
          args: [config]
        } as any], [config.listSelector]);

        const evaluationPromise = page.evaluate((cfg) => window.scrapeList(cfg), config);
        const timeoutPromise = new Promise<any[]>((_, reject) =>
          setTimeout(() => reject(new Error('Page evaluation timeout')), 10000)
        );

        let results;
        try {
          results = await Promise.race([evaluationPromise, timeoutPromise]);
        } catch (error: any) {
          debugLog(`Page evaluation failed: ${error.message}`);
          return;
        }
        const sortedKeys = results.length > 0 ? Object.keys(results[0]).sort() : [];
        const newResults = results.filter(item => {
            const uniqueKey = sortedKeys.map(k => {
              const v = (item as any)[k];
              return v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
            }).join('\x00');
            if (scrapedItems.has(uniqueKey)) return false;
            scrapedItems.add(uniqueKey);
            return true;
        });
        
        let itemsToAdd = newResults;
        if (config.limit) {
          const remainingCapacity = config.limit - allResults.length;
          if (remainingCapacity <= 0) {
            itemsToAdd = [];
          } else if (newResults.length > remainingCapacity) {
            itemsToAdd = newResults.slice(0, remainingCapacity);
          }
        }
        allResults = allResults.concat(itemsToAdd);

        this.serializableDataByType[actionType][actionName] = [...allResults];
        await this.options.serializableCallback({
          scrapeList: this.serializableDataByType['scrapeList'],
          scrapeSchema: this.serializableDataByType['scrapeSchema'],
          crawl: this.serializableDataByType['crawl'] || {},
          search: this.serializableDataByType['search'] || {}
        });
    };

    const checkLimit = () => {
        if (config.limit && allResults.length >= config.limit) {
            allResults = allResults.slice(0, config.limit);
            return true;
        }
        return false;
    };

    // Helper function to detect if a selector is XPath
    const isXPathSelector = (selector: string): boolean => {
      return selector.startsWith('//') ||
        selector.startsWith('/') ||
        selector.startsWith('./') ||
        selector.includes('contains(@') ||
        selector.includes('[count(') ||
        selector.includes('@class=') ||
        selector.includes('@id=') ||
        selector.includes(' and ') ||
        selector.includes(' or ');
    };

    // with a filter, a load can bring only rows that are filtered out, so
    // progress is counted on the list items on the page instead of kept rows.
    const hasFilters = Object.values(config.fields || {}).some((field: any) => field?.filter?.value);
    // a table container grows by rows, so its rows are counted instead.
    const countListItems = (selector: string) => page.evaluate(({ selector, xpath }) => {
      const items: Element[] = [];
      if (xpath) {
        const result = document.evaluate(selector, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (let i = 0; i < result.snapshotLength; i++) items.push(result.snapshotItem(i) as Element);
      } else {
        items.push(...Array.from(document.querySelectorAll(selector)));
      }
      return items.reduce((count, item) => count + (item.getElementsByTagName('tr').length || 1), 0);
    }, { selector, xpath: isXPathSelector(selector) });
    const progressCount = async (): Promise<number> =>
      hasFilters ? countListItems(config.listSelector).catch(() => allResults.length) : allResults.length;

    // Helper function to wait for selector (CSS or XPath)
    const waitForSelectorUniversal = async (selector: string, options: any = {}): Promise<ElementHandle | null> => {
      try {
        if (isXPathSelector(selector)) {
          // Use XPath locator
          const locator = page.locator(`xpath=${selector}`);
          await locator.waitFor({
            state: 'attached',
            timeout: options.timeout || 10000
          });
          return await locator.elementHandle();
        } else {
          // Use CSS selector
          return await page.waitForSelector(selector, {
            state: 'attached',
            timeout: options.timeout || 10000
          });
        }
      } catch (error: any) {
        return null;
      }
    };

    // Enhanced button finder with retry mechanism
    const findWorkingButton = async (selectors: string[]): Promise<{
      button: ElementHandle | null,
      workingSelector: string | null,
      updatedSelectors: string[]
    }> => {
      const startTime = Date.now();
      const MAX_BUTTON_SEARCH_TIME = 15000;
      let updatedSelectors = [...selectors];

      for (let i = 0; i < selectors.length; i++) {
        if (Date.now() - startTime > MAX_BUTTON_SEARCH_TIME) {
          debugLog(`Button search timeout reached (${MAX_BUTTON_SEARCH_TIME}ms), aborting`);
          break;
        }
        const selector = selectors[i];
        let retryCount = 0;
        let selectorSuccess = false;
        
        while (retryCount < MAX_RETRIES && !selectorSuccess) {
          try {
            const button = await waitForSelectorUniversal(selector, { timeout: 2000 });

            if (button) {
              debugLog('Found working selector:', selector);
              return {
                button,
                workingSelector: selector,
                updatedSelectors
              };
            } else {
              retryCount++;
              debugLog(`Selector "${selector}" not found: attempt ${retryCount}/${MAX_RETRIES}`);

              if (retryCount < MAX_RETRIES) {
                await page.waitForTimeout(RETRY_DELAY);
              } else {
                debugLog(`Removing failed selector "${selector}" after ${MAX_RETRIES} attempts`);
                updatedSelectors = updatedSelectors.filter(s => s !== selector);
                selectorSuccess = true;
              }
            }
          } catch (error: any) {
            retryCount++;
            debugLog(`Selector "${selector}" error: attempt ${retryCount}/${MAX_RETRIES} - ${error.message}`);

            if (retryCount < MAX_RETRIES) {
              await page.waitForTimeout(RETRY_DELAY);
            } else {
              debugLog(`Removing failed selector "${selector}" after ${MAX_RETRIES} attempts`);
              updatedSelectors = updatedSelectors.filter(s => s !== selector);
              selectorSuccess = true;
            }
          }
        }
      }
    
      return { 
        button: null, 
        workingSelector: null,
        updatedSelectors 
      };
    };

    const retryOperation = async (operation: () => Promise<boolean>, retryCount = 0): Promise<boolean> => {
        try {
            return await operation();
        } catch (error: any) {
            if (retryCount < MAX_RETRIES) {
                debugLog(`Retrying operation. Attempt ${retryCount + 1} of ${MAX_RETRIES}`);
                await page.waitForTimeout(RETRY_DELAY);
                return retryOperation(operation, retryCount + 1);
            }
            debugLog(`Operation failed after ${MAX_RETRIES} retries`);
            return false;
        }
    };

    let availableSelectors = config.pagination.selector.split(',');
    let unchangedResultCounter = 0;

    try {
      while (true) {
        if (this.isAborted) {
          this.log('Workflow aborted during pagination loop', Level.WARN);
          return allResults;
        }
        
        switch (config.pagination.type) {
          case 'scrollDown': {
            let previousResultCount = await progressCount();

            await scrapeCurrentPage();
            
            if (checkLimit()) {
              return allResults;
            }

            const scrollIterations = 3;
            for (let i = 0; i < scrollIterations; i++) {
              await page.evaluate(() => {
                window.scrollBy(0, window.innerHeight * 0.8);
              });
              await page.waitForTimeout(500);
            }

            await page.waitForTimeout(2000);

            try {
              await page.evaluate((listSelector) => {
                const isXPath = listSelector.startsWith('//') || listSelector.startsWith('/');
                let lastElement: Element | null = null;

                if (isXPath) {
                  const result = document.evaluate(listSelector, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
                  if (result.snapshotLength > 0) {
                    lastElement = result.snapshotItem(result.snapshotLength - 1) as Element;
                  }
                } else {
                  const elements = document.querySelectorAll(listSelector);
                  if (elements.length > 0) {
                    lastElement = elements[elements.length - 1] as Element;
                  }
                }

                if (lastElement) {
                  lastElement.scrollIntoView({ behavior: 'smooth', block: 'end' });
                }
              }, config.listSelector);
              await page.waitForTimeout(1500);
            } catch (e) {
            }

            const currentHeight = await page.evaluate(() => {
              return Math.max(
                document.body.scrollHeight,
                document.documentElement.scrollHeight
              );
            });
            const currentResultCount = await progressCount();
            
            if (currentResultCount === previousResultCount) {
              unchangedResultCounter++;
              if (unchangedResultCounter >= MAX_UNCHANGED_RESULTS) {
                return allResults;
              }
            } else {
              unchangedResultCounter = 0;
            }
            
            if (currentHeight === previousHeight) {
              return allResults;
            }

            previousHeight = currentHeight;
            break;
          }

          case 'scrollUp': {
            let previousResultCount = await progressCount();

            await scrapeCurrentPage();
            
            if (checkLimit()) {
              return allResults;
            }

            await page.evaluate(() => window.scrollTo(0, 0));
            await page.waitForTimeout(2000);

            const currentTopHeight = await page.evaluate(() => document.documentElement.scrollTop);
            const currentResultCount = await progressCount();
            
            if (currentResultCount === previousResultCount) {
              unchangedResultCounter++;              
              if (unchangedResultCounter >= MAX_UNCHANGED_RESULTS) {
                return allResults;
              }
            } else {
              unchangedResultCounter = 0;
            }

            if (currentTopHeight === 0) {
              return allResults;
            }

            previousHeight = currentTopHeight;
            break;
          }

          case 'clickNext': {
            const currentUrl = page.url();
            visitedUrls.add(currentUrl);
            
            await scrapeCurrentPage();
            if (checkLimit()) return allResults;
          
            const { button, workingSelector, updatedSelectors } = await findWorkingButton(availableSelectors);
            
            availableSelectors = updatedSelectors;
          
            if (!button || !workingSelector) {
              // Final retry for navigation when no selectors work
              const success = await retryOperation(async () => {
                try {
                  await page.evaluate(() => window.history.forward());
                  const newUrl = page.url();
                  return !visitedUrls.has(newUrl);
                } catch {
                  return false;
                }
              });
                
              if (!success) return allResults;
              break;
            }
          
            let retryCount = 0;
            let paginationSuccess = false;
            
            // Capture basic content signature before click - with XPath support
            const captureContentSignature = async () => {
              return await page.evaluate((listSelector) => {
                const isXPath = (selector: string) => {
                  return selector.startsWith('//') || selector.startsWith('./') || selector.includes('::');
                };
                
                let items: NodeListOf<Element> | Element[] = [];
                
                if (isXPath(listSelector)) {
                  try {
                    // Use XPath to find elements
                    const xpathResult = document.evaluate(
                      listSelector,
                      document,
                      null,
                      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
                      null
                    );
                    
                    items = [];
                    for (let i = 0; i < xpathResult.snapshotLength; i++) {
                      const node = xpathResult.snapshotItem(i);
                      if (node && node.nodeType === Node.ELEMENT_NODE) {
                        items.push(node as Element);
                      }
                    }
                  } catch (xpathError) {
                    console.warn('XPath evaluation failed, trying CSS selector as fallback:', xpathError);
                    // Fallback to CSS selector
                    try {
                      items = document.querySelectorAll(listSelector);
                    } catch (cssError) {
                      console.warn('CSS selector fallback also failed:', cssError);
                      items = [];
                    }
                  }
                } else {
                  try {
                    // Use CSS selector
                    items = document.querySelectorAll(listSelector);
                  } catch (cssError) {
                    console.warn('CSS selector failed:', cssError);
                    items = [];
                  }
                }
                
                return {
                  url: window.location.href,
                  itemCount: items.length,
                  firstItems: Array.from(items).slice(0, 3).map(el => el.textContent || '').join('|')
                };
              }, config.listSelector);
            };
          
            const beforeSignature = await captureContentSignature();
            debugLog(`Before click: ${beforeSignature.itemCount} items`);
            if (beforeSignature.firstItems) {
              visitedSignatures.add(beforeSignature.firstItems);
            }
          
            while (retryCount < MAX_RETRIES && !paginationSuccess) {
              try {
                try {
                  await Promise.all([
                    page.waitForNavigation({ 
                      waitUntil: 'networkidle',
                      timeout: 15000 
                    }).catch(e => {
                      throw e; 
                    }),
                    page.locator(workingSelector).first().click()
                  ]);
                  debugLog("Navigation successful after regular click");
                  await page.waitForTimeout(2000);
                  paginationSuccess = true;
                } catch (navError) {
                  debugLog("Regular click with navigation failed, trying dispatch event with navigation");
                  try {
                    await Promise.all([
                      page.waitForNavigation({ 
                        waitUntil: 'networkidle',
                        timeout: 15000 
                      }).catch(e => {
                        throw e; 
                      }),
                      page.locator(workingSelector).first().dispatchEvent('click')
                    ]);
                    debugLog("Navigation successful after dispatch event");
                    await page.waitForTimeout(2000);
                    paginationSuccess = true;
                  } catch (dispatchNavError) {
                    try {
                      await page.locator(workingSelector).first().click();
                      await page.waitForTimeout(2000);
                    } catch (clickError) {
                      await page.locator(workingSelector).first().dispatchEvent('click');
                      await page.waitForTimeout(2000);
                    }
                  }
                }
                
                await page.waitForLoadState(this.getNavigationWaitStrategy(), { timeout: 15000 }).catch(() => {});
                
                if (!paginationSuccess) {
                  const newUrl = page.url();
                  const afterSignature = await captureContentSignature();
                  
                  if (newUrl !== currentUrl && !visitedUrls.has(newUrl)) {
                    debugLog(`URL changed to ${newUrl}`);
                    visitedUrls.add(newUrl);
                    if (afterSignature.firstItems) visitedSignatures.add(afterSignature.firstItems);
                    paginationSuccess = true;
                  }
                  else if (afterSignature.firstItems !== beforeSignature.firstItems && !visitedSignatures.has(afterSignature.firstItems)) {
                    debugLog("Content changed without URL change");
                    if (afterSignature.firstItems) visitedSignatures.add(afterSignature.firstItems);
                    paginationSuccess = true;
                  }
                  else if (afterSignature.itemCount !== beforeSignature.itemCount && !visitedSignatures.has(afterSignature.firstItems)) {
                    debugLog(`Item count changed from ${beforeSignature.itemCount} to ${afterSignature.itemCount}`);
                    if (afterSignature.firstItems) visitedSignatures.add(afterSignature.firstItems);
                    paginationSuccess = true;
                  }
                  else {
                    debugLog('Pagination appears to have cycled back to previously seen content/URL — treating as no progress');
                  }
                }
              } catch (error: any) {
                debugLog(`Pagination attempt ${retryCount + 1} failed: ${error.message}`);
              }
              
              if (!paginationSuccess) {
                retryCount++;
                if (retryCount < MAX_RETRIES) {
                  debugLog(`Retrying pagination - attempt ${retryCount + 1} of ${MAX_RETRIES}`);
                  await page.waitForTimeout(RETRY_DELAY);
                }
              }
            }
          
            if (!paginationSuccess) {
              debugLog(`Pagination failed after ${MAX_RETRIES} attempts`);
              return allResults;
            }
            
            break;
          }

          case 'clickLoadMore': {
            await scrapeCurrentPage();
            if (checkLimit()) return allResults;

            let loadMoreCounter = 0;
            const MAX_LOAD_MORE_ITERATIONS = 100;
            const loadMoreStartTime = Date.now();
            const MAX_LOAD_MORE_TIME = 30 * 60 * 1000;
            let useScrollFallback = false;
            let scrollFallbackUnchangedCount = 0;
            let previousResultCount = await progressCount();
            let noNewItemsCounter = 0;
            const MAX_NO_NEW_ITEMS = 5;

            while (true) {
              if (this.isAborted) {
                this.log('Workflow aborted during pagination loop', Level.WARN);
                return allResults;
              }

              if (loadMoreCounter >= MAX_LOAD_MORE_ITERATIONS) {
                await new Promise(resolve => setImmediate(resolve));
              }

              if (Date.now() - loadMoreStartTime > MAX_LOAD_MORE_TIME) {
                debugLog('Max load more time exceeded, stopping pagination');
                return allResults;
              }

              if (useScrollFallback) {
                const prevCount = allResults.length;
                const prevHeight = await page.evaluate(() =>
                  Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)
                );
                await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
                await page.waitForTimeout(1500);
                await scrapeCurrentPage();
                if (checkLimit()) return allResults;

                const newHeight = await page.evaluate(() =>
                  Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)
                );
                const newItemsFound = allResults.length - prevCount;
                const heightGrew = newHeight > prevHeight;

                if (newItemsFound === 0 && !heightGrew) {
                  scrollFallbackUnchangedCount++;
                  debugLog(`Scroll fallback: no new items (${scrollFallbackUnchangedCount}/${MAX_UNCHANGED_RESULTS})`);
                  if (scrollFallbackUnchangedCount >= MAX_UNCHANGED_RESULTS) {
                    debugLog('Scroll fallback exhausted, stopping pagination');
                    return allResults;
                  }
                } else {
                  scrollFallbackUnchangedCount = 0;
                }
                loadMoreCounter++;
                continue;
              }

              const { button: loadMoreButton, workingSelector, updatedSelectors } = await findWorkingButton(availableSelectors);

              availableSelectors = updatedSelectors;

              if (!workingSelector || !loadMoreButton) {
                debugLog('No Load More button found, probing for scroll-based fallback...');
                const prevCount = allResults.length;
                const prevHeight = await page.evaluate(() =>
                  Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)
                );
                await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
                await page.waitForTimeout(2000);
                await scrapeCurrentPage();

                const newHeight = await page.evaluate(() =>
                  Math.max(document.body.scrollHeight, document.documentElement.scrollHeight)
                );
                const scrollLoadedItems = allResults.length > prevCount;
                const heightGrew = newHeight > prevHeight;

                if (scrollLoadedItems || heightGrew) {
                  debugLog('Hybrid pagination detected: Load More button gone but scroll loads content. Switching to scroll mode.');
                  useScrollFallback = true;
                  scrollFallbackUnchangedCount = 0;
                  loadMoreCounter++;
                  if (checkLimit()) return allResults;
                  continue;
                }

                debugLog('No working Load More selector and scroll produced no new content, stopping');
                return allResults;
              }
          
              let retryCount = 0;
              let clickSuccess = false;
          
              while (retryCount < MAX_RETRIES && !clickSuccess) {
                try {
                  try {
                    await loadMoreButton.click();
                    clickSuccess = true;
                  } catch (error: any) {
                    debugLog(`Regular click failed on attempt ${retryCount + 1}. Trying DispatchEvent`);
                    
                    // If regular click fails, try dispatchEvent
                    try {
                      await loadMoreButton.dispatchEvent('click');
                      clickSuccess = true;
                    } catch (dispatchError) {
                      debugLog(`DispatchEvent failed on attempt ${retryCount + 1}.`);
                      throw dispatchError; // Propagate error to trigger retry
                    }
                  }
          
                  if (clickSuccess) {
                    await page.waitForTimeout(1000);
                    loadMoreCounter++;
                    debugLog(`Successfully clicked Load More button (${loadMoreCounter} times)`);
                  }
                } catch (error: any) {
                  debugLog(`Click attempt ${retryCount + 1} failed completely.`);
                  retryCount++;
                  
                  if (retryCount < MAX_RETRIES) {
                    debugLog(`Retrying click - attempt ${retryCount + 1} of ${MAX_RETRIES}`);
                    await page.waitForTimeout(RETRY_DELAY);
                  }
                }
              }
          
              if (!clickSuccess) {
                debugLog(`Load More clicking failed after ${MAX_RETRIES} attempts`);
                return allResults;
              }
          
              // Wait for content to load and check scroll height
              await page.waitForTimeout(2000);
              await page.evaluate(() => {
                const scrollHeight = Math.max(
                  document.body.scrollHeight,
                  document.documentElement.scrollHeight
                );

                window.scrollTo(0, scrollHeight);
              });
              await page.waitForTimeout(2000);

              const currentHeight = await page.evaluate(() => {
                return Math.max(
                  document.body.scrollHeight,
                  document.documentElement.scrollHeight
                );
              });
              const heightChanged = currentHeight !== previousHeight;
              previousHeight = currentHeight;
              
              await scrapeCurrentPage();
              
              const currentResultCount = await progressCount();
              const newItemsAdded = currentResultCount > previousResultCount;
                          
              if (!newItemsAdded) {
                noNewItemsCounter++;
                debugLog(`No new items added after click (${noNewItemsCounter}/${MAX_NO_NEW_ITEMS})`);
                
                if (noNewItemsCounter >= MAX_NO_NEW_ITEMS) {
                  debugLog(`Stopping after ${MAX_NO_NEW_ITEMS} clicks with no new items`);
                  return allResults;
                }
              } else {
                noNewItemsCounter = 0;
                previousResultCount = currentResultCount;
              }
              
              if (checkLimit()) return allResults;     
              
              if (!heightChanged) {
                debugLog('No more items loaded after Load More');
                return allResults;
              }
            }
          }

          default: {
            await scrapeCurrentPage();
            return allResults;
          }
        }

        if (checkLimit()) break;
      }
    } catch (error: any) {
        debugLog(`Fatal error: ${error.message}`);
        return allResults;
    }

    return allResults;
  }

  private getMatchingActionId(workflow: Workflow, pageState: PageState, usedActions: string[]) {
    for (let actionId = workflow.length - 1; actionId >= 0; actionId--) {
      const step = workflow[actionId];
      const isApplicable = this.applicable(step.where, pageState, usedActions);
      console.log("-------------------------------------------------------------");
      console.log(`Where:`, step.where);
      console.log(`Page state:`, pageState);
      console.log(`Match result: ${isApplicable}`);
      console.log("-------------------------------------------------------------");
      
      if (isApplicable) {
          return actionId;
      }
    }
  }

  private removeShadowSelectors(workflow: Workflow) {
    for (let actionId = workflow.length - 1; actionId >= 0; actionId--) {
      const step = workflow[actionId];
      
      // Check if step has where and selectors
      if (step.where && Array.isArray(step.where.selectors)) {
          // Filter out selectors that contain ">>"
          step.where.selectors = step.where.selectors.filter(selector => !selector.includes('>>'));
      }
    }
  
    return workflow;
  }

  private removeSpecialSelectors(workflow: Workflow) {
    for (let actionId = workflow.length - 1; actionId >= 0; actionId--) {
        const step = workflow[actionId];
        
        if (step.where && Array.isArray(step.where.selectors)) {
            // Filter out if selector has EITHER ":>>" OR ">>"
            step.where.selectors = step.where.selectors.filter(selector => 
                !(selector.includes(':>>') || selector.includes('>>'))
            );
        }
    }

    return workflow;
  }

  private async runLoop(p: Page, workflow: Workflow) {
    if (this.isAborted) {
      this.log('Workflow aborted in runLoop', Level.WARN);
      return;
    }

    let workflowCopy: Workflow = JSON.parse(JSON.stringify(workflow));

    workflowCopy = this.removeSpecialSelectors(workflowCopy);

    const usedActions: string[] = [];
    let selectors: string[] = [];
    let lastAction = null;
    let actionId = -1
    let repeatCount = 0;

    /**
    *  Enables the interpreter functionality for popup windows.
    * User-requested concurrency should be entirely managed by the concurrency manager,
    * e.g. via `enqueueLinks`.
    */
    const popupHandler = (popup: Page) => {
      this.concurrency.addJob(() => this.runLoop(popup, workflowCopy));
    };
    p.on('popup', popupHandler);

    /* eslint no-constant-condition: ["warn", { "checkLoops": false }] */
    let loopIterations = 0;
    const MAX_LOOP_ITERATIONS = 1000; // Circuit breaker

    // Cleanup function to remove popup listener
    const cleanup = () => {
      try {
        if (!p.isClosed()) {
          p.removeListener('popup', popupHandler);
        }
      } catch (cleanupError) {
      }
    };
    
    while (true) {
      if (this.isAborted) {
        this.log('Workflow aborted during step execution', Level.WARN);
        cleanup();
        return;
      }

      // Circuit breaker to prevent infinite loops
      if (++loopIterations > MAX_LOOP_ITERATIONS) {
        this.log('Maximum loop iterations reached, terminating to prevent infinite loop', Level.ERROR);
        cleanup();
        return;
      }
      
      // Checks whether the page was closed from outside,
      //  or the workflow execution has been stopped via `interpreter.stop()`
      if (p.isClosed() || !this.stopper) {
        cleanup();
        return;
      }

      try {
        await p.waitForLoadState();
      } catch (e) {
        cleanup();
        await p.close();
        return;
      }

      if (workflowCopy.length === 0) {
        this.log('All actions completed. Workflow finished.', Level.LOG);
        cleanup();
        return;
      }

      // let pageState = {};
      // try {
      //   // Check if page is still valid before accessing state
      //   if (p.isClosed()) {
      //     this.log('Page was closed during execution', Level.WARN);
      //     return;
      //   }
        
      //   pageState = await this.getState(p, workflowCopy, selectors);
      //   selectors = [];
      //   console.log("Empty selectors:", selectors)
      // } catch (e: any) {
      //   this.log(`Failed to get page state: ${e.message}`, Level.ERROR);
      //   // If state access fails, attempt graceful recovery
      //   if (p.isClosed()) {
      //     this.log('Browser has been closed, terminating workflow', Level.WARN);
      //     return;
      //   }
      //   // For other errors, continue with empty state to avoid complete failure
      //   pageState = { url: p.url(), selectors: [], cookies: {} };
      // }

      // if (this.options.debug) {
      //   this.log(`Current state is: \n${JSON.stringify(pageState, null, 2)}`, Level.WARN);
      // }

      // const actionId = workflow.findIndex((step) => {
      //   const isApplicable = this.applicable(step.where, pageState, usedActions);
      //   console.log("-------------------------------------------------------------");
      //   console.log(`Where:`, step.where);
      //   console.log(`Page state:`, pageState);
      //   console.log(`Match result: ${isApplicable}`);
      //   console.log("-------------------------------------------------------------");
      //   return isApplicable;
      // });

      // actionId = this.getMatchingActionId(workflowCopy, pageState, usedActions);

      const actionId = workflowCopy.length - 1;
      const action = workflowCopy[actionId];

      console.log("MATCHED ACTION:", action);
      console.log("MATCHED ACTION ID:", actionId);
      this.log(`Matched ${JSON.stringify(action?.where)}`, Level.LOG);

      if (action) { // action is matched
        if (this.options.debugChannel?.activeId) {
          this.options.debugChannel.activeId(actionId);
        }
        
        repeatCount = action === lastAction ? repeatCount + 1 : 0;
        
        console.log("REPEAT COUNT", repeatCount);
        if (this.options.maxRepeats && repeatCount > this.options.maxRepeats) {

          const failedAction = (action?.what?.find((w: any) => w?.action !== 'flag')?.action) || 'unknown';
          const maxRepeats = this.options.maxRepeats;
          this.log(`Action ${String(failedAction)} exceeded max retries (${maxRepeats})`, Level.ERROR);
          cleanup();
          throw new Error(`Action ${String(failedAction)} exceeded max retries (${maxRepeats})`);
        }
        lastAction = action;
        
        if (this.isAborted) {
          this.log('Workflow aborted before action execution', Level.WARN);
          return;
        }

        try {
          console.log("Carrying out:", action.what);
          await this.carryOutSteps(p, action.what, workflowCopy);
          usedActions.push(action.id ?? 'undefined');

          workflowCopy.splice(actionId, 1);
          console.log(`Action with ID ${action.id} removed from the workflow copy.`);

          this.executedActions++;
          const percentage = Math.round((this.executedActions / this.totalActions) * 100);

          if (this.options.debugChannel?.progressUpdate) {
            this.options.debugChannel.progressUpdate(
              this.executedActions,
              this.totalActions,
              percentage
            );
          }
          
          // const newSelectors = this.getPreviousSelectors(workflow, actionId);
          // const newSelectors = this.getSelectors(workflowCopy);
          // newSelectors.forEach(selector => {
          //     if (!selectors.includes(selector)) {
          //         selectors.push(selector);
          //     }
          // });
          
          // Reset loop iteration counter on successful action
          loopIterations = 0;
        } catch (e) {
          this.log(<Error>e, Level.ERROR);
          // Don't crash on individual action failures - continue with next iteration
          continue;
        }
      } else {
        //await this.disableAdBlocker(p);
        cleanup();
        return;
      }
    }
  }

  private async ensureScriptsLoaded(page: Page) {
    try {
      const evaluationPromise = page.evaluate(() =>
        typeof window.scrape === 'function' &&
        typeof window.scrapeSchema === 'function' &&
        typeof window.scrapeList === 'function' &&
        typeof window.scrapeListAuto === 'function' &&
        typeof window.scrollDown === 'function' &&
        typeof window.scrollUp === 'function'
      );

      const timeoutPromise = new Promise<boolean>((_, reject) =>
        setTimeout(() => reject(new Error('Script check timeout')), 3000)
      );

      const isScriptLoaded = await Promise.race([
        evaluationPromise,
        timeoutPromise
      ]);

      if (!isScriptLoaded) {
        await page.addInitScript({ path: path.join(__dirname, 'browserSide', 'scraper.js') });
      }
    } catch (error: any) {
      this.log(`Script check failed, adding script anyway: ${error.message}`, Level.WARN);
      try {
        await page.addInitScript({ path: path.join(__dirname, 'browserSide', 'scraper.js') });
      } catch (scriptError: any) {
        this.log(`Failed to add script: ${scriptError.message}`, Level.ERROR);
      }
    }
  }

  /**
   * Spawns a browser context and runs given workflow.
   * \
   * Resolves after the playback is finished.
   * @param {Page} [page] Page to run the workflow on.
   * @param {ParamType} params Workflow specific, set of parameters
   *  for the `{$param: nameofparam}` fields.
   */
  public async run(page: Page, params?: ParamType): Promise<void> {
    if (this.stopper) {
      throw new Error('This Interpreter is already running a workflow. To run another workflow, please, spawn another Interpreter.');
    }
    this.isAborted = false;
    this.log('Starting the workflow.', Level.LOG);
    const context = page.context();

    page.setDefaultNavigationTimeout(100000);
    
    // Check proxy settings from context options
    const contextOptions = (context as any)._options;
    const hasProxy = !!contextOptions?.proxy;
    
    this.log(`Proxy settings: ${hasProxy ? `Proxy is configured...` : 'No proxy configured...'}`);
    
    if (hasProxy) {
        if (contextOptions.proxy.username) {
            this.log(`Proxy authenticated...`);
        }
    }
    /**
     * `this.workflow` with the parameters initialized.
     */
    this.initializedWorkflow = Preprocessor.initWorkflow(this.workflow, params);

    this.totalActions = this.initializedWorkflow.length;
    this.executedActions = 0;

    if (this.options.debugChannel?.progressUpdate) {
      this.options.debugChannel.progressUpdate(0, this.totalActions, 0);
    }

    await this.ensureScriptsLoaded(page);

    this.stopper = () => {
      this.stopper = null;
    };

    this.concurrency.addJob(() => this.runLoop(page, this.initializedWorkflow!));

    await this.concurrency.waitForCompletion();

    this.stopper = null;
  }

  public async stop(): Promise<void> {
    if (this.stopper) {
      await this.stopper();
      this.stopper = null;
    } else {
      throw new Error('Cannot stop, there is no running workflow!');
    }
  }
  /**
   * Cleanup method to release resources and prevent memory leaks
   * Call this when the interpreter is no longer needed
   */
  public async cleanup(): Promise<void> {
    try {
      // Stop any running workflows first
      if (this.stopper) {
        try {
          await this.stop();
        } catch (error: any) {
          this.log(`Error stopping workflow during cleanup: ${error.message}`, Level.WARN);
        }
      }

      // Clear accumulated data to free memory
      this.cumulativeResults = [];
      this.namedResults = {};
      this.serializableDataByType = { scrapeList: {}, scrapeSchema: {}, crawl: {}, search: {} };

      // Reset state (isAborted is intentionally NOT reset here — it must
      // remain true so that in-flight crawl loops see the abort flag and exit.
      // It is reset at the start of run() instead.)
      this.initializedWorkflow = null;

      this.log('Interpreter cleanup completed', Level.DEBUG);
    } catch (error: any) {
      this.log(`Error during interpreter cleanup: ${error.message}`, Level.ERROR);
      throw error;
    }
  }
}
