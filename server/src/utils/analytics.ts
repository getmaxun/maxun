import { PostHog } from 'posthog-node'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { ANALYTICS_ID } from '../constants/config'

const posthogClient = new PostHog(
    'phc_19FEaqf2nfrvPoNcw6H7YjhERoiXJ7kamkQrvvFnQhw',
    { host: 'https://us.i.posthog.com' }
)

const DEFAULT_DISTINCT_ID = "oss";

function getOssVersion() {
    try {
        const packageJsonPath = path.resolve(process.cwd(), 'package.json');
        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

        return packageJson.version || 'unknown';
    } catch {
        return 'unknown';
    }
}

function analyticsMetadata() {
    return {
        os: os.type().toLowerCase(),
        oss_version: getOssVersion(),
        machine: os.arch(),
        platform: os.platform(),
        node_version: process.version,
        environment: process.env.ENV || 'production',
    };
}

/**
 * Returns a copy of `value` with `headers` and `cookies` removed from every
 * `scrapeOptions` object (robot meta, crawl / search configs), so credentials
 * saved on a robot never leave the server in telemetry. The input is not changed.
 */
export function redactScrapeSecrets(value: any): any {
    if (Array.isArray(value)) return value.map(redactScrapeSecrets);
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    const out: Record<string, any> = {};
    for (const [key, child] of Object.entries(value)) {
        if (key === 'scrapeOptions' && child && typeof child === 'object' && !Array.isArray(child)) {
            const { headers, cookies, ...rest } = child as Record<string, any>;
            out[key] = rest;
        } else {
            out[key] = redactScrapeSecrets(child);
        }
    }
    return out;
}

export function capture(event: any, data = {}) {
    if (process.env.MAXUN_TELEMETRY !== 'true') return;

    const distinctId = ANALYTICS_ID || DEFAULT_DISTINCT_ID;
    const payload = { ...redactScrapeSecrets(data), ...analyticsMetadata() };

    posthogClient.capture({
        distinctId,
        event,
        properties: payload,
    });
}
