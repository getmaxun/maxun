/**
 * Crawl option fields shared by the create and edit pages.
 */
import React from 'react';
import { TextField } from '@mui/material';

export const CRAWL_CONCURRENCY_MIN = 1;
export const CRAWL_CONCURRENCY_MAX = 10;
/** The engine's default when a crawl config has no `concurrency`. */
export const CRAWL_CONCURRENCY_DEFAULT = 3;

export const clampCrawlConcurrency = (value: number): number =>
  Number.isFinite(value)
    ? Math.min(CRAWL_CONCURRENCY_MAX, Math.max(CRAWL_CONCURRENCY_MIN, Math.floor(value)))
    : CRAWL_CONCURRENCY_DEFAULT;

/** Pages processed in parallel: 1 to 10. */
export const ConcurrencyField: React.FC<{
  value: number;
  onChange: (value: number) => void;
  helperText?: string;
  size?: 'small' | 'medium';
  sx?: object;
}> = ({ value, onChange, helperText, size = 'small', sx }) => (
  <TextField
    label="Concurrency"
    type="number"
    size={size}
    fullWidth
    value={value}
    onChange={(e) => {
      const parsed = parseInt(e.target.value, 10);
      if (!Number.isNaN(parsed)) onChange(clampCrawlConcurrency(parsed));
    }}
    inputProps={{ min: CRAWL_CONCURRENCY_MIN, max: CRAWL_CONCURRENCY_MAX, 'aria-label': 'Concurrency' }}
    helperText={`${helperText ?? 'Pages loaded at the same time'} (${CRAWL_CONCURRENCY_MIN}–${CRAWL_CONCURRENCY_MAX}).`}
    sx={sx}
  />
);
