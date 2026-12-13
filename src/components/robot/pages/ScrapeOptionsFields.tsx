/**
 * "Advanced options" fields for scrape robots and for every page of a crawl or
 * search robot. Holds form state only; buildScrapeOptions() turns it into the API shape.
 */
import React from 'react';
import { Autocomplete, Box, Button, Chip, IconButton, TextField, Typography } from '@mui/material';
import { Add, DeleteOutline } from '@mui/icons-material';
import { OptionField, OptionRow } from './createRobotUI';
import {
  CookieRow,
  HeaderRow,
  SCRAPE_OPTION_LIMITS as L,
  ScrapeOptionsForm,
} from '../../../constants/scrapeOptions';

const numberError = (raw: string, min: number, max: number): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!/^\d+$/.test(trimmed)) return 'Enter a whole number of milliseconds.';
  const value = parseInt(trimmed, 10);
  return value < min || value > max ? `Must be between ${min} and ${max}.` : '';
};

/**
 * Free-text list entered as chips (type, then press Enter). Empty and
 * duplicate entries are dropped; `validateItem` marks bad chips and shows the
 * first problem under the field.
 */
export const ChipListField: React.FC<{
  label: string;
  helperText: string;
  placeholder?: string;
  value: string[];
  onChange: (value: string[]) => void;
  maxItems?: number;
  validateItem?: (item: string) => string;
}> = ({ label, helperText, placeholder, value, onChange, maxItems, validateItem }) => {
  const itemErrors = validateItem ? value.map((item) => validateItem(item)) : [];
  const firstBad = itemErrors.findIndex(Boolean);
  const error = maxItems !== undefined && value.length > maxItems
    ? `At most ${maxItems} entries.`
    : firstBad >= 0 ? `"${value[firstBad]}": ${itemErrors[firstBad]}` : '';
  return (
    <Autocomplete
      multiple
      freeSolo
      autoSelect
      options={[] as string[]}
      value={value}
      onChange={(_, next) => {
        const cleaned = (next as string[]).map((v) => v.trim()).filter(Boolean);
        onChange(Array.from(new Set(cleaned)));
      }}
      renderTags={(tags, getTagProps) =>
        tags.map((tag, index) => {
          const { key, ...tagProps } = getTagProps({ index });
          return (
            <Chip
              key={key}
              size="small"
              label={tag}
              color={itemErrors[index] ? 'error' : 'default'}
              variant={itemErrors[index] ? 'outlined' : 'filled'}
              title={itemErrors[index] || undefined}
              {...tagProps}
            />
          );
        })
      }
      renderInput={(params) => (
        <TextField
          {...params}
          label={label}
          size="small"
          placeholder={value.length === 0 ? placeholder : ''}
          InputLabelProps={{ ...params.InputLabelProps, shrink: true }}
          error={!!error}
          helperText={error || helperText}
          FormHelperTextProps={{ sx: { ml: 0 } }}
        />
      )}
    />
  );
};

const selectorError = (selector: string) =>
  selector.length > L.selectorMaxLength ? `Must be at most ${L.selectorMaxLength} characters.` : '';

const SelectorListField: React.FC<{
  label: string;
  helperText: string;
  value: string[];
  onChange: (value: string[]) => void;
}> = ({ label, helperText, value, onChange }) => (
  <ChipListField
    label={label}
    helperText={helperText}
    placeholder="e.g. article or .content, then press Enter"
    value={value}
    onChange={onChange}
    maxItems={L.maxTags}
    validateItem={selectorError}
  />
);

export const ScrapeOptionsFields: React.FC<{
  value: ScrapeOptionsForm;
  onChange: (value: ScrapeOptionsForm) => void;
  /** Mobile emulation only applies to single-page scrapes. */
  allowMobile?: boolean;
}> = ({ value, onChange, allowMobile = true }) => {
  const set = <K extends keyof ScrapeOptionsForm>(key: K, next: ScrapeOptionsForm[K]) =>
    onChange({ ...value, [key]: next });

  const updateHeader = (index: number, patch: Partial<HeaderRow>) =>
    set('headers', value.headers.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const updateCookie = (index: number, patch: Partial<CookieRow>) =>
    set('cookies', value.cookies.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const waitForError = numberError(value.waitFor, L.waitForMin, L.waitForMax);
  const timeoutError = numberError(value.timeout, L.timeoutMin, L.timeoutMax);

  return (
    <Box>
      <OptionRow
        title="Only main content"
        description="Strip navigation, headers, footers and sidebars before converting the page."
        checked={value.onlyMainContent}
        onChange={(checked) => set('onlyMainContent', checked)}
      />

      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, columnGap: 2 }}>
        <OptionField>
          <TextField
            label="Wait for (ms)"
            placeholder="0"
            size="small"
            fullWidth
            value={value.waitFor}
            onChange={(e) => set('waitFor', e.target.value.replace(/[^0-9]/g, ''))}
            inputProps={{ inputMode: 'numeric' }}
            InputLabelProps={{ shrink: true }}
            error={!!waitForError}
            helperText={waitForError || `Extra wait after the page loads (max ${L.waitForMax}).`}
            FormHelperTextProps={{ sx: { ml: 0 } }}
          />
        </OptionField>
        <OptionField>
          <TextField
            label="Timeout (ms)"
            placeholder="30000"
            size="small"
            fullWidth
            value={value.timeout}
            onChange={(e) => set('timeout', e.target.value.replace(/[^0-9]/g, ''))}
            inputProps={{ inputMode: 'numeric' }}
            InputLabelProps={{ shrink: true }}
            error={!!timeoutError}
            helperText={timeoutError || `Page load timeout (${L.timeoutMin}–${L.timeoutMax}).`}
            FormHelperTextProps={{ sx: { ml: 0 } }}
          />
        </OptionField>
      </Box>

      <OptionField>
        <TextField
          label="Wait for selector"
          placeholder="#main-content"
          size="small"
          fullWidth
          value={value.waitForSelector}
          onChange={(e) => set('waitForSelector', e.target.value)}
          inputProps={{ maxLength: L.selectorMaxLength }}
          InputLabelProps={{ shrink: true }}
          helperText="CSS selector that must appear before the page is captured."
          FormHelperTextProps={{ sx: { ml: 0 } }}
        />
      </OptionField>

      <OptionField>
        <SelectorListField
          label="Include selectors"
          helperText="Keep only these elements. Leave empty to keep everything."
          value={value.includeTags}
          onChange={(next) => set('includeTags', next)}
        />
      </OptionField>
      <OptionField>
        <SelectorListField
          label="Exclude selectors"
          helperText="Remove these elements before converting."
          value={value.excludeTags}
          onChange={(next) => set('excludeTags', next)}
        />
      </OptionField>

      <OptionField>
        <Typography sx={{ fontSize: 15, fontWeight: 500 }}>Headers</Typography>
        <Typography sx={{ fontSize: 13, color: 'text.secondary', mb: 1 }}>
          Extra HTTP headers sent with every request. Use Cookies below instead of a Cookie header.
        </Typography>
        {value.headers.map((row, index) => (
          <Box key={index} sx={{ display: 'flex', gap: 1, mb: 1, alignItems: 'center' }}>
            <TextField
              size="small"
              placeholder="Header name"
              value={row.key}
              onChange={(e) => updateHeader(index, { key: e.target.value })}
              inputProps={{ 'aria-label': 'Header name' }}
              sx={{ flex: 1 }}
            />
            <TextField
              size="small"
              placeholder="Value"
              value={row.value}
              onChange={(e) => updateHeader(index, { value: e.target.value })}
              inputProps={{ 'aria-label': 'Header value', maxLength: L.headerValueMaxLength }}
              sx={{ flex: 2 }}
            />
            <IconButton
              size="small"
              aria-label="Remove header"
              onClick={() => set('headers', value.headers.filter((_, i) => i !== index))}
            >
              <DeleteOutline fontSize="small" />
            </IconButton>
          </Box>
        ))}
        <Button
          type="button"
          size="small"
          startIcon={<Add />}
          disabled={value.headers.length >= L.maxHeaders}
          onClick={() => set('headers', [...value.headers, { key: '', value: '' }])}
          sx={{ textTransform: 'none', px: 0 }}
        >
          Add header
        </Button>
      </OptionField>

      <OptionField>
        <Typography sx={{ fontSize: 15, fontWeight: 500 }}>Cookies</Typography>
        <Typography sx={{ fontSize: 13, color: 'text.secondary', mb: 1 }}>
          Domain defaults to the page's host when left blank.
        </Typography>
        {value.cookies.map((row, index) => (
          <Box key={index} sx={{ display: 'flex', gap: 1, mb: 1, alignItems: 'center' }}>
            <TextField
              size="small"
              placeholder="Name"
              value={row.name}
              onChange={(e) => updateCookie(index, { name: e.target.value })}
              inputProps={{ 'aria-label': 'Cookie name' }}
              sx={{ flex: 1 }}
            />
            <TextField
              size="small"
              placeholder="Value"
              value={row.value}
              onChange={(e) => updateCookie(index, { value: e.target.value })}
              inputProps={{ 'aria-label': 'Cookie value' }}
              sx={{ flex: 1.5 }}
            />
            <TextField
              size="small"
              placeholder="Domain (optional)"
              value={row.domain}
              onChange={(e) => updateCookie(index, { domain: e.target.value })}
              inputProps={{ 'aria-label': 'Cookie domain' }}
              sx={{ flex: 1 }}
            />
            <IconButton
              size="small"
              aria-label="Remove cookie"
              onClick={() => set('cookies', value.cookies.filter((_, i) => i !== index))}
            >
              <DeleteOutline fontSize="small" />
            </IconButton>
          </Box>
        ))}
        <Button
          type="button"
          size="small"
          startIcon={<Add />}
          disabled={value.cookies.length >= L.maxCookies}
          onClick={() => set('cookies', [...value.cookies, { name: '', value: '', domain: '' }])}
          sx={{ textTransform: 'none', px: 0 }}
        >
          Add cookie
        </Button>
      </OptionField>

      {allowMobile && (
        <OptionRow
          title="Mobile"
          description="Load the page with a phone-sized viewport and mobile user agent."
          checked={value.mobile}
          onChange={(checked) => set('mobile', checked)}
        />
      )}
      <OptionRow
        title="Block ads"
        description="Skip requests to common ad and tracker hosts."
        checked={value.blockAds}
        onChange={(checked) => set('blockAds', checked)}
      />
    </Box>
  );
};
