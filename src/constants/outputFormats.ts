export const OUTPUT_FORMAT_OPTIONS = [
  'markdown',
  'html',
  'rawHtml',
  'text',
  'links',
  'summary',
  'json',
  'screenshot-visible',
  'screenshot-fullpage',
] as const;

export type OutputFormats = (typeof OUTPUT_FORMAT_OPTIONS)[number];

export const DEFAULT_OUTPUT_FORMATS: OutputFormats[] = ['markdown'];

export const DOC_PARSE_FORMAT_OPTIONS: OutputFormats[] = ['markdown', 'html', 'links', 'summary'];

export const OUTPUT_FORMAT_LABELS: Record<OutputFormats, string> = {
  markdown: 'Markdown',
  html: 'HTML',
  rawHtml: 'Raw HTML',
  text: 'Text Content',
  links: 'Links',
  summary: 'Summary',
  json: 'JSON',
  'screenshot-visible': 'Screenshot (Visible)',
  'screenshot-fullpage': 'Screenshot (Full Page)',
};
