/**
 * User-supplied JSON Schemas for LLM extraction (the `json` output format).
 *
 * A draft-07 subset: `type`, `properties`, `items`, `required`, `enum`,
 * `description` (plus `title`, `format`, `additionalProperties: boolean` and
 * `$schema`, which generated schemas carry). References, combinators and
 * conditionals are rejected with a 400 so the caller knows the schema was not
 * applied as written.
 *
 * The schema is stored with the robot as given, used as-is to tell the model
 * what to return, and every run's output is checked against it. A small
 * validator lives here instead of ajv: ajv is only a devDependency, and the
 * subset is small enough that the checks below cover it completely.
 */

export const MAX_SCHEMA_BYTES = 32 * 1024;
export const MAX_SCHEMA_DEPTH = 6;
export const MAX_SCHEMA_PROPERTIES = 200;
const MAX_ENUM_VALUES = 200;
const MAX_PROPERTY_NAME_CHARS = 100;
const MAX_DESCRIPTION_CHARS = 2000;

export type JsonSchemaType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';

export interface JsonSchema {
  $schema?: string;
  type?: JsonSchemaType | JsonSchemaType[];
  title?: string;
  description?: string;
  format?: string;
  enum?: Array<string | number | boolean | null>;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: boolean;
}

const SCHEMA_TYPES: JsonSchemaType[] = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];
export const ALLOWED_SCHEMA_KEYWORDS = [
  'type', 'properties', 'items', 'required', 'enum', 'description',
  'title', 'format', 'additionalProperties', '$schema',
] as const;
const ALLOWED_KEYWORD_SET = new Set<string>(ALLOWED_SCHEMA_KEYWORDS);

export type SchemaInputResult =
  | { ok: true; schema: JsonSchema }
  | { ok: false; error: string };

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const typesOf = (schema: JsonSchema): JsonSchemaType[] => {
  if (Array.isArray(schema.type)) return schema.type;
  if (schema.type) return [schema.type];
  // Untyped but shaped: treat like the shape it has.
  if (schema.properties) return ['object'];
  if (schema.items) return ['array'];
  return [];
};

/**
 * Validates the shape of a user schema. Accepts an object or (multipart
 * bodies) its JSON text. `root` sets what the top level may be: documents
 * produce one object of fields; web agents also accept a top-level array.
 */
export function parseUserJsonSchema(
  input: unknown,
  options: { root?: 'object' | 'object-or-array'; field?: string } = {},
): SchemaInputResult {
  const field = options.field || 'schema';
  let raw: unknown = input;
  if (typeof raw === 'string') {
    if (Buffer.byteLength(raw, 'utf8') > MAX_SCHEMA_BYTES) {
      return { ok: false, error: `${field} must be at most ${MAX_SCHEMA_BYTES / 1024}KB` };
    }
    try {
      raw = JSON.parse(raw);
    } catch {
      return { ok: false, error: `${field} must be a JSON Schema object (invalid JSON)` };
    }
  }
  if (!isPlainObject(raw)) return { ok: false, error: `${field} must be a JSON Schema object` };

  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, error: `${field} must be plain JSON` };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SCHEMA_BYTES) {
    return { ok: false, error: `${field} must be at most ${MAX_SCHEMA_BYTES / 1024}KB` };
  }

  const schema = JSON.parse(serialized) as JsonSchema;
  const state = { properties: 0 };
  const error = checkSchemaNode(schema, field, 1, state);
  if (error) return { ok: false, error };

  const rootTypes = typesOf(schema);
  const allowedRoots: JsonSchemaType[] = options.root === 'object' ? ['object'] : ['object', 'array'];
  if (rootTypes.length === 0 || !rootTypes.some((type) => allowedRoots.includes(type)) || rootTypes.some((type) => type !== 'null' && !allowedRoots.includes(type))) {
    return { ok: false, error: `${field} must have type ${allowedRoots.map((t) => `"${t}"`).join(' or ')} at the top level` };
  }
  if (typesOf(schema).includes('object') && (!schema.properties || Object.keys(schema.properties).length === 0)) {
    return { ok: false, error: `${field} must list at least one property under "properties"` };
  }
  return { ok: true, schema };
}

function checkSchemaNode(node: unknown, path: string, depth: number, state: { properties: number }): string | null {
  if (!isPlainObject(node)) return `${path} must be an object`;
  if (depth > MAX_SCHEMA_DEPTH) return `${path} is nested too deeply (max depth ${MAX_SCHEMA_DEPTH})`;

  const unknown = Object.keys(node).filter((key) => !ALLOWED_KEYWORD_SET.has(key));
  if (unknown.length) {
    return `${path} uses unsupported keyword(s): ${unknown.join(', ')}. Supported: ${ALLOWED_SCHEMA_KEYWORDS.join(', ')}`;
  }

  if (node.type !== undefined) {
    const list = Array.isArray(node.type) ? node.type : [node.type];
    if (list.length === 0 || list.some((type: unknown) => typeof type !== 'string' || !SCHEMA_TYPES.includes(type as JsonSchemaType))) {
      return `${path}.type must be one of ${SCHEMA_TYPES.join(', ')} (or an array of them)`;
    }
    if (new Set(list).size !== list.length) return `${path}.type has duplicate entries`;
  }
  for (const key of ['description', 'title', 'format', '$schema'] as const) {
    if (node[key] !== undefined && (typeof node[key] !== 'string' || node[key].length > MAX_DESCRIPTION_CHARS)) {
      return `${path}.${key} must be a string of at most ${MAX_DESCRIPTION_CHARS} characters`;
    }
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    return `${path}.additionalProperties must be a boolean (schemas are not supported here)`;
  }
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > MAX_ENUM_VALUES) {
      return `${path}.enum must be a non-empty array of at most ${MAX_ENUM_VALUES} values`;
    }
    if (node.enum.some((value: unknown) => value !== null && !['string', 'number', 'boolean'].includes(typeof value))) {
      return `${path}.enum values must be strings, numbers, booleans or null`;
    }
  }

  const types = typesOf(node as JsonSchema);
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) return `${path}.properties must be an object`;
    if (types.length && !types.includes('object')) return `${path}.properties is only allowed on objects`;
    for (const [name, child] of Object.entries(node.properties)) {
      if (!name.trim() || name.length > MAX_PROPERTY_NAME_CHARS) {
        return `${path}.properties: property names must be 1-${MAX_PROPERTY_NAME_CHARS} characters`;
      }
      state.properties += 1;
      if (state.properties > MAX_SCHEMA_PROPERTIES) return `schema has too many properties (max ${MAX_SCHEMA_PROPERTIES})`;
      const error = checkSchemaNode(child, `${path}.properties.${name}`, depth + 1, state);
      if (error) return error;
    }
  }
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((name: unknown) => typeof name !== 'string')) {
      return `${path}.required must be an array of property names`;
    }
    const missing = node.required.filter((name: string) => !node.properties || !(name in node.properties));
    if (missing.length) return `${path}.required names unknown properties: ${missing.join(', ')}`;
  }
  if (node.items !== undefined) {
    if (Array.isArray(node.items)) return `${path}.items must be a single schema (tuple items are not supported)`;
    if (types.length && !types.includes('array')) return `${path}.items is only allowed on arrays`;
    const error = checkSchemaNode(node.items, `${path}.items`, depth + 1, state);
    if (error) return error;
  }
  if (types.includes('array') && node.items === undefined) return `${path}.items is required for arrays`;
  return null;
}

// ---------------------------------------------------------------------------
// Output validation
// ---------------------------------------------------------------------------

export interface ValidateOptions {
  /**
   * Convert scraped text to the schema's type where it is unambiguous
   * ("$1,299.00" → 1299, "yes" → true, 42 → "42"). Values are changed in place.
   */
  coerce?: boolean;
  /** Stop collecting messages after this many (validation itself continues). */
  maxErrors?: number;
}

const NUMBER_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

/** "$1,299.00" → 1299, "12 %" → 12, "1.5k" → null (ambiguous). */
export function coerceNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Magnitude suffixes ("1.5k", "2 million") would silently lose a factor.
  const trailing = trimmed.replace(/[()]/g, '').match(/[^\d.]+$/)?.[0] || '';
  if (/^\s*(k|m|mm|b|bn|t|thousand|million|billion|trillion|lakh|crore)\b/i.test(trailing)) return null;
  const negative = /^\(.*\)$/.test(trimmed) || /^-/.test(trimmed.replace(/^[^\d-]+/, ''));
  const cleaned = trimmed
    .replace(/[()]/g, '')
    .replace(/^[^\d.+-]+/, '')       // leading currency / labels
    .replace(/[^\d.]+$/, '')         // trailing units / currency / %
    .replace(/(\d),(?=\d{3}(\D|$))/g, '$1'); // thousands separators
  if (!NUMBER_TEXT.test(cleaned)) return null;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) return null;
  return negative && parsed > 0 ? -parsed : parsed;
}

const coerceBoolean = (value: unknown): boolean | null => {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (['true', 'yes', 'y', '1'].includes(normalized)) return true;
  if (['false', 'no', 'n', '0'].includes(normalized)) return false;
  return null;
};

const describe = (value: unknown): string => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

const matchesType = (value: unknown, type: JsonSchemaType): boolean => {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'null': return value === null;
  }
};

const coerceTo = (value: unknown, type: JsonSchemaType): { ok: boolean; value?: unknown } => {
  if (type === 'number' || type === 'integer') {
    const n = coerceNumber(value);
    if (n === null || (type === 'integer' && !Number.isInteger(n))) return { ok: false };
    return { ok: true, value: n };
  }
  if (type === 'boolean') {
    const b = coerceBoolean(value);
    return b === null ? { ok: false } : { ok: true, value: b };
  }
  if (type === 'string' && (typeof value === 'number' || typeof value === 'boolean')) {
    return { ok: true, value: String(value) };
  }
  return { ok: false };
};

/**
 * Checks `value` against `schema` and returns the (possibly coerced) value and
 * the problems found. Missing and null values count as absent: they only fail
 * when the property is required (extraction reports "not found" as null).
 */
export function validateAgainstSchema(
  value: unknown,
  schema: JsonSchema,
  options: ValidateOptions = {},
): { value: unknown; errors: string[] } {
  const errors: string[] = [];
  const maxErrors = options.maxErrors ?? 20;
  const push = (message: string) => { if (errors.length < maxErrors) errors.push(message); };
  let failures = 0;

  const visit = (current: unknown, node: JsonSchema, path: string): unknown => {
    const types = typesOf(node);
    let next = current;

    if (types.length && !types.some((type) => matchesType(next, type))) {
      const coerced = options.coerce && next !== null && next !== undefined
        ? types.map((type) => coerceTo(next, type)).find((attempt) => attempt.ok)
        : undefined;
      if (coerced) {
        next = coerced.value;
      } else {
        failures++;
        push(`${path || '(root)'}: expected ${types.join(' or ')}, got ${describe(next)}`);
        return next;
      }
    }

    if (node.enum && !node.enum.some((allowed) => allowed === next)) {
      failures++;
      push(`${path || '(root)'}: ${JSON.stringify(next)?.slice(0, 80)} is not one of ${node.enum.map((v) => JSON.stringify(v)).join(', ').slice(0, 200)}`);
    }

    if (isPlainObject(next) && node.properties) {
      const obj = next as Record<string, unknown>;
      for (const name of node.required || []) {
        if (obj[name] === undefined || obj[name] === null || obj[name] === '') {
          failures++;
          push(`${path ? `${path}.` : ''}${name}: is required`);
        }
      }
      for (const [name, child] of Object.entries(node.properties)) {
        if (obj[name] === undefined || obj[name] === null) continue;
        const updated = visit(obj[name], child, `${path ? `${path}.` : ''}${name}`);
        if (updated !== obj[name]) obj[name] = updated;
      }
      if (node.additionalProperties === false) {
        const extra = Object.keys(obj).filter((name) => !(name in node.properties!));
        if (extra.length) {
          failures++;
          push(`${path || '(root)'}: unexpected propert${extra.length === 1 ? 'y' : 'ies'} ${extra.slice(0, 5).join(', ')}`);
        }
      }
    }

    if (Array.isArray(next) && node.items) {
      const list = next as unknown[];
      for (let i = 0; i < list.length; i++) {
        if (list[i] === undefined || list[i] === null) continue;
        const updated = visit(list[i], node.items, `${path}[${i}]`);
        if (updated !== list[i]) list[i] = updated;
      }
    }
    return next;
  };

  const result = visit(value, schema, '');
  if (failures > errors.length && errors.length >= maxErrors) {
    errors.push(`... and ${failures - errors.length} more`);
  }
  return { value: result, errors };
}

/**
 * Validates a list of items (rows) against an item schema. Coerced values are
 * written back into `items`. Returns how many items failed and a few sample
 * messages, each prefixed with the item's index.
 */
export function validateItems(
  items: unknown[],
  itemSchema: JsonSchema,
  options: ValidateOptions = {},
): { invalid: number; samples: string[] } {
  let invalid = 0;
  const samples: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const { value, errors } = validateAgainstSchema(items[i], itemSchema, { ...options, maxErrors: 3 });
    if (value !== items[i]) items[i] = value;
    if (errors.length) {
      invalid++;
      if (samples.length < 5) samples.push(`item ${i}: ${errors.join(', ')}`);
    }
  }
  return { invalid, samples };
}

