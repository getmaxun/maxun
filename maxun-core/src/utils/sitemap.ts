const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/**
 * Returns the URL written in the raw XML text of a sitemap `<loc>`. The sitemap
 * protocol requires URLs to be entity-escaped, so `?a=1&b=2` is listed as
 * `?a=1&amp;b=2`. Each entity is decoded once; anything that is not a valid
 * entity (e.g. a bare `&`) is left as it is. Some generators wrap the URL in
 * `<![CDATA[...]]>` instead, where the text is literal and nothing is decoded.
 */
export function parseSitemapLoc(raw: string): string {
  const cdata = raw.match(/^\s*<!\[CDATA\[(.*)\]\]>\s*$/);
  if (cdata) return cdata[1];
  return raw.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([\da-fA-F]+));/g, (entity, name, dec, hex) => {
    if (name) return XML_ENTITIES[name];
    const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}
