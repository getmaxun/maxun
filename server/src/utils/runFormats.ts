export function runTextAndLinks(output?: Record<string, any> | null) {
  const firstText = (entries: unknown): string | undefined =>
    Array.isArray(entries) ? entries[0]?.content || undefined : undefined;

  const text = firstText(output?.text) || firstText(output?.scrape?.text);
  const entries = output?.links ?? output?.scrape?.links;
  // Scrape runs store { url } entries, while document runs store URL strings.
  const links = Array.isArray(entries)
    ? entries.map(entry => typeof entry === 'string' ? entry : entry?.url)
        .filter((url): url is string => typeof url === 'string')
    : undefined;

  return { text, links };
}
