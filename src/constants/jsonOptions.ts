/**
 * Settings for the "json" output format (LLM extraction): a prompt and/or a
 * JSON Schema describing what to pull out of each page. Stored with the robot
 * as `recording_meta.jsonOptions` and extracted with the robot's LLM settings.
 *
 * The schema checks below mirror the server-side validator
 * (`parseUserJsonSchema`, root "object"), so a schema accepted here is
 * accepted when the robot is saved.
 */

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

export interface JsonOptions {
  prompt?: string;
  schema?: JsonSchema;
}

/** Limits mirrored from the server-side validator. */
export const JSON_OPTION_LIMITS = {
  promptMaxChars: 5000,
  schemaMaxBytes: 32 * 1024,
  schemaMaxDepth: 6,
  schemaMaxProperties: 200,
  enumMaxValues: 200,
  propertyNameMaxChars: 100,
  descriptionMaxChars: 2000,
} as const;

export const JSON_SCHEMA_TYPES: JsonSchemaType[] = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];

export const ALLOWED_SCHEMA_KEYWORDS = [
  'type', 'properties', 'items', 'required', 'enum', 'description',
  'title', 'format', 'additionalProperties', '$schema',
] as const;
const ALLOWED_KEYWORD_SET = new Set<string>(ALLOWED_SCHEMA_KEYWORDS);

const isPlainObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

const typesOf = (schema: JsonSchema): JsonSchemaType[] => {
  if (Array.isArray(schema.type)) return schema.type;
  if (schema.type) return [schema.type];
  if (schema.properties) return ['object'];
  if (schema.items) return ['array'];
  return [];
};

const checkSchemaNode = (node: unknown, path: string, depth: number, state: { properties: number }): string | null => {
  const L = JSON_OPTION_LIMITS;
  if (!isPlainObject(node)) return `${path} must be an object`;
  if (depth > L.schemaMaxDepth) return `${path} is nested too deeply (max depth ${L.schemaMaxDepth})`;

  const unknown = Object.keys(node).filter((key) => !ALLOWED_KEYWORD_SET.has(key));
  if (unknown.length) {
    return `${path} uses unsupported keyword(s): ${unknown.join(', ')}. Supported: ${ALLOWED_SCHEMA_KEYWORDS.join(', ')}`;
  }

  if (node.type !== undefined) {
    const list = Array.isArray(node.type) ? node.type : [node.type];
    if (list.length === 0 || list.some((type: unknown) => typeof type !== 'string' || !JSON_SCHEMA_TYPES.includes(type as JsonSchemaType))) {
      return `${path}.type must be one of ${JSON_SCHEMA_TYPES.join(', ')} (or an array of them)`;
    }
    if (new Set(list).size !== list.length) return `${path}.type has duplicate entries`;
  }
  for (const key of ['description', 'title', 'format', '$schema'] as const) {
    if (node[key] !== undefined && (typeof node[key] !== 'string' || node[key].length > L.descriptionMaxChars)) {
      return `${path}.${key} must be a string of at most ${L.descriptionMaxChars} characters`;
    }
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    return `${path}.additionalProperties must be a boolean (schemas are not supported here)`;
  }
  if (node.enum !== undefined) {
    if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.length > L.enumMaxValues) {
      return `${path}.enum must be a non-empty array of at most ${L.enumMaxValues} values`;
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
      if (!name.trim() || name.length > L.propertyNameMaxChars) {
        return `${path}.properties: property names must be 1-${L.propertyNameMaxChars} characters`;
      }
      state.properties += 1;
      if (state.properties > L.schemaMaxProperties) return `schema has too many properties (max ${L.schemaMaxProperties})`;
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
};

/**
 * Validates a schema given as an object or as JSON text. The top level must be
 * an object with at least one property, as the server requires.
 */
export const parseJsonSchema = (
  input: unknown,
  field = 'schema'
): { ok: true; schema: JsonSchema } | { ok: false; error: string } => {
  const L = JSON_OPTION_LIMITS;
  let raw: unknown = input;
  if (typeof raw === 'string') {
    if (byteLength(raw) > L.schemaMaxBytes) return { ok: false, error: `${field} must be at most ${L.schemaMaxBytes / 1024}KB` };
    try {
      raw = JSON.parse(raw);
    } catch (error: any) {
      return { ok: false, error: `${field} is not valid JSON${error?.message ? `: ${error.message}` : ''}` };
    }
  }
  if (!isPlainObject(raw)) return { ok: false, error: `${field} must be a JSON Schema object` };

  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    return { ok: false, error: `${field} must be plain JSON` };
  }
  if (byteLength(serialized) > L.schemaMaxBytes) return { ok: false, error: `${field} must be at most ${L.schemaMaxBytes / 1024}KB` };

  const schema = JSON.parse(serialized) as JsonSchema;
  const error = checkSchemaNode(schema, field, 1, { properties: 0 });
  if (error) return { ok: false, error };

  const rootTypes = typesOf(schema);
  if (rootTypes.length === 0 || !rootTypes.includes('object') || rootTypes.some((type) => type !== 'null' && type !== 'object')) {
    return { ok: false, error: `${field} must have type "object" at the top level` };
  }
  if (!schema.properties || Object.keys(schema.properties).length === 0) {
    return { ok: false, error: `${field} must list at least one property under "properties"` };
  }
  return { ok: true, schema };
};

/** Editable form state; the schema is kept as text so it can be typed freely. */
export interface JsonOptionsForm {
  prompt: string;
  schemaText: string;
}

export const EMPTY_JSON_OPTIONS_FORM: JsonOptionsForm = { prompt: '', schemaText: '' };

/** Builds form state from stored options (edit page). Invalid values are ignored. */
export const jsonOptionsToForm = (options?: JsonOptions | null): JsonOptionsForm => {
  if (!isPlainObject(options)) return { ...EMPTY_JSON_OPTIONS_FORM };
  return {
    prompt: typeof options.prompt === 'string' ? options.prompt : '',
    schemaText: isPlainObject(options.schema)
      ? JSON.stringify(options.schema, null, 2)
      : typeof options.schema === 'string' ? options.schema : '',
  };
};

/** Problem with the prompt field, or '' when it is fine. */
export const jsonPromptError = (prompt: string): string =>
  prompt.length > JSON_OPTION_LIMITS.promptMaxChars
    ? `The prompt must be at most ${JSON_OPTION_LIMITS.promptMaxChars.toLocaleString()} characters.`
    : '';

/** Problem with the schema text, or '' when it is empty or valid. */
export const jsonSchemaTextError = (schemaText: string): string => {
  if (!schemaText.trim()) return '';
  const parsed = parseJsonSchema(schemaText);
  return parsed.ok ? '' : parsed.error;
};

/**
 * Validates the form and converts it to the API shape. Returns `options` only
 * when "json" is among `formats` (otherwise nothing is sent), or the first
 * validation error.
 */
export const buildJsonOptions = (
  form: JsonOptionsForm,
  formats: readonly string[]
): { options?: JsonOptions; error?: string } => {
  if (!formats.includes('json')) return {};
  const prompt = form.prompt.trim();
  const promptError = jsonPromptError(prompt);
  if (promptError) return { error: `JSON format: ${promptError}` };

  const options: JsonOptions = {};
  if (prompt) options.prompt = prompt;
  if (form.schemaText.trim()) {
    const parsed = parseJsonSchema(form.schemaText);
    if (!parsed.ok) return { error: `JSON format: ${parsed.error}` };
    options.schema = parsed.schema;
  }
  if (!options.prompt && !options.schema) {
    return { error: 'JSON format: describe what to extract with a prompt, a schema, or both.' };
  }
  return { options };
};

/** A row of the "Build from fields" helper. */
export interface SchemaFieldRow {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'string[]';
  description: string;
  required: boolean;
}

export const SCHEMA_FIELD_TYPES: Array<{ value: SchemaFieldRow['type']; label: string }> = [
  { value: 'string', label: 'Text' },
  { value: 'number', label: 'Number' },
  { value: 'integer', label: 'Whole number' },
  { value: 'boolean', label: 'Yes / no' },
  { value: 'string[]', label: 'List of text' },
];

/** Turns helper rows into an object schema. Rows without a name are skipped. */
export const schemaFromFields = (rows: SchemaFieldRow[]): JsonSchema => {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  rows.forEach((row) => {
    const name = row.name.trim();
    if (!name || properties[name]) return;
    const description = row.description.trim();
    const node: JsonSchema = row.type === 'string[]'
      ? { type: 'array', items: { type: 'string' } }
      : { type: row.type };
    if (description) node.description = description;
    properties[name] = node;
    if (row.required) required.push(name);
  });
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
};

/** Example used by the "Insert example" button. */
export const SAMPLE_JSON_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Main heading of the page' },
    price: { type: 'number', description: 'Price as a number, without currency symbols' },
    inStock: { type: 'boolean' },
    features: { type: 'array', items: { type: 'string' } },
  },
  required: ['title'],
};
