/**
 * Settings for the "json" output format: what the LLM should extract from each
 * page, as a prompt and/or a JSON Schema. Shown wherever the format list
 * includes "json". Holds form state only; buildJsonOptions() turns it into the
 * API shape and reports the first problem.
 */
import React, { useMemo, useState } from 'react';
import { Box, Button, Checkbox, FormControlLabel, IconButton, MenuItem, TextField, Typography } from '@mui/material';
import { Add, DeleteOutline } from '@mui/icons-material';
import { BRAND } from './createRobotUI';
import {
  JSON_OPTION_LIMITS as L,
  JsonOptionsForm,
  SAMPLE_JSON_SCHEMA,
  SCHEMA_FIELD_TYPES,
  SchemaFieldRow,
  jsonPromptError,
  jsonSchemaTextError,
  parseJsonSchema,
  schemaFromFields,
} from '../../../constants/jsonOptions';

const EMPTY_FIELD_ROW: SchemaFieldRow = { name: '', type: 'string', description: '', required: false };

const textButtonSx = { textTransform: 'none', px: 1, minWidth: 0, color: 'text.secondary' } as const;

export const JsonOptionsFields: React.FC<{
  value: JsonOptionsForm;
  onChange: (value: JsonOptionsForm) => void;
  /** Extra line under the heading, e.g. how often extraction runs. */
  description?: string;
}> = ({ value, onChange, description = 'The LLM reads every page and returns structured data in a "json" field.' }) => {
  const [builderOpen, setBuilderOpen] = useState(false);
  const [fieldRows, setFieldRows] = useState<SchemaFieldRow[]>([{ ...EMPTY_FIELD_ROW }]);

  const promptError = jsonPromptError(value.prompt);
  const schemaError = useMemo(() => jsonSchemaTextError(value.schemaText), [value.schemaText]);
  const missingBoth = !value.prompt.trim() && !value.schemaText.trim();

  const set = (patch: Partial<JsonOptionsForm>) => onChange({ ...value, ...patch });
  const updateRow = (index: number, patch: Partial<SchemaFieldRow>) =>
    setFieldRows((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const formatSchema = () => {
    const parsed = parseJsonSchema(value.schemaText);
    if (parsed.ok) set({ schemaText: JSON.stringify(parsed.schema, null, 2) });
  };

  const namedRows = fieldRows.filter((row) => row.name.trim());
  const applyFields = () => {
    if (namedRows.length === 0) return;
    set({ schemaText: JSON.stringify(schemaFromFields(fieldRows), null, 2) });
    setBuilderOpen(false);
  };

  return (
    <Box
      sx={{ border: 1, borderColor: 'divider', borderRadius: 2, p: 2, mt: 1, mb: 1 }}
      data-testid="json-options-fields"
    >
      <Typography sx={{ fontSize: 15, fontWeight: 500 }}>JSON extraction</Typography>
      <Typography sx={{ fontSize: 13, color: 'text.secondary', mt: 0.25, mb: 1.5 }}>
        {description} Give a prompt, a schema, or both.
      </Typography>

      <TextField
        label="Prompt"
        placeholder="Example: Extract the product name, price and whether it is in stock."
        size="small"
        fullWidth
        multiline
        minRows={2}
        value={value.prompt}
        onChange={(e) => set({ prompt: e.target.value })}
        InputLabelProps={{ shrink: true }}
        error={!!promptError}
        helperText={promptError || `${value.prompt.length.toLocaleString()} / ${L.promptMaxChars.toLocaleString()} characters`}
        FormHelperTextProps={{ sx: { ml: 0, textAlign: promptError ? 'left' : 'right' } }}
      />

      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', mt: 2, mb: 0.5 }}>
        <Typography sx={{ fontSize: 14, fontWeight: 500 }}>JSON Schema (optional)</Typography>
        <Box sx={{ display: 'flex', flexWrap: 'wrap' }}>
          <Button type="button" size="small" sx={textButtonSx} onClick={() => setBuilderOpen((open) => !open)}>
            {builderOpen ? 'Hide field builder' : 'Build from fields'}
          </Button>
          <Button type="button" size="small" sx={textButtonSx} onClick={() => set({ schemaText: JSON.stringify(SAMPLE_JSON_SCHEMA, null, 2) })}>
            Insert example
          </Button>
          {value.schemaText.trim() && !schemaError && (
            <Button type="button" size="small" sx={textButtonSx} onClick={formatSchema}>
              Format
            </Button>
          )}
          {value.schemaText && (
            <Button type="button" size="small" sx={textButtonSx} onClick={() => set({ schemaText: '' })}>
              Clear
            </Button>
          )}
        </Box>
      </Box>

      {builderOpen && (
        <Box sx={{ bgcolor: 'action.hover', borderRadius: 1, p: 1.5, mb: 1.5 }} data-testid="json-schema-builder">
          {fieldRows.map((row, index) => (
            <Box key={index} sx={{ display: 'flex', gap: 1, mb: 1, alignItems: 'center', flexWrap: { xs: 'wrap', sm: 'nowrap' } }}>
              <TextField
                size="small"
                placeholder="Field name"
                value={row.name}
                onChange={(e) => updateRow(index, { name: e.target.value })}
                inputProps={{ 'aria-label': 'Field name', maxLength: L.propertyNameMaxChars }}
                sx={{ flex: 1.2, minWidth: 120 }}
              />
              <TextField
                select
                size="small"
                value={row.type}
                onChange={(e) => updateRow(index, { type: e.target.value as SchemaFieldRow['type'] })}
                inputProps={{ 'aria-label': 'Field type' }}
                sx={{ flex: 1, minWidth: 120 }}
              >
                {SCHEMA_FIELD_TYPES.map((option) => (
                  <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>
                ))}
              </TextField>
              <TextField
                size="small"
                placeholder="Description (optional)"
                value={row.description}
                onChange={(e) => updateRow(index, { description: e.target.value })}
                inputProps={{ 'aria-label': 'Field description', maxLength: L.descriptionMaxChars }}
                sx={{ flex: 2, minWidth: 140 }}
              />
              <FormControlLabel
                control={
                  <Checkbox
                    size="small"
                    checked={row.required}
                    onChange={(e) => updateRow(index, { required: e.target.checked })}
                    sx={{ '&.Mui-checked': { color: BRAND } }}
                  />
                }
                label={<Typography sx={{ fontSize: 13 }}>Required</Typography>}
                sx={{ mr: 0 }}
              />
              <IconButton
                size="small"
                aria-label="Remove field"
                disabled={fieldRows.length === 1}
                onClick={() => setFieldRows((rows) => rows.filter((_, i) => i !== index))}
              >
                <DeleteOutline fontSize="small" />
              </IconButton>
            </Box>
          ))}
          <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
            <Button
              type="button"
              size="small"
              startIcon={<Add />}
              disabled={fieldRows.length >= L.schemaMaxProperties}
              onClick={() => setFieldRows((rows) => [...rows, { ...EMPTY_FIELD_ROW }])}
              sx={{ textTransform: 'none', px: 0 }}
            >
              Add field
            </Button>
            <Button
              type="button"
              size="small"
              variant="outlined"
              disabled={namedRows.length === 0}
              onClick={applyFields}
              sx={{ textTransform: 'none' }}
            >
              {value.schemaText.trim() ? 'Replace schema with these fields' : 'Use these fields'}
            </Button>
          </Box>
        </Box>
      )}

      <TextField
        placeholder={'{\n  "type": "object",\n  "properties": {\n    "name": { "type": "string" }\n  }\n}'}
        size="small"
        fullWidth
        multiline
        minRows={4}
        maxRows={16}
        value={value.schemaText}
        onChange={(e) => set({ schemaText: e.target.value })}
        inputProps={{ 'aria-label': 'JSON Schema', spellCheck: false, style: { fontFamily: 'monospace', fontSize: 13 } }}
        error={!!schemaError}
        helperText={
          schemaError
          || 'A JSON Schema object (type, properties, items, required, enum, description). No $ref or combinators; max depth 6, 200 properties, 32KB.'
        }
        FormHelperTextProps={{ sx: { ml: 0 } }}
      />

      {missingBoth && (
        <Typography sx={{ fontSize: 13, color: 'warning.main', mt: 1 }}>
          Add a prompt or a schema to use the JSON format.
        </Typography>
      )}
    </Box>
  );
};
