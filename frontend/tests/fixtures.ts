import type { BookOut, GapOut, JobDetailOut, QuoteDetailOut } from '../src/api/types'

const createdAt = '2026-09-28T00:00:00+00:00'

export function bookFixture(length: number, overrides: Partial<BookOut> = {}): BookOut {
  return {
    id: 'b1',
    title: '雨夜',
    format: 'TXT',
    source_sha256: 'a'.repeat(64),
    import_status: 'COMPLETED',
    read_position_cp: 0,
    reading_mode: 'initial',
    version: 1,
    active_version_id: 'v1',
    active_version: {
      id: 'v1',
      encoding: 'utf-8',
      parser_version: 'txt-1',
      normalization_version: 'canonical-lf-1',
      canonical_sha256: 'b'.repeat(64),
      canonical_length_cp: length,
      warnings: [],
      created_at: createdAt,
    },
    created_at: createdAt,
    updated_at: createdAt,
    ...overrides,
  }
}

type Quote = QuoteDetailOut['quote']

export function quoteFixture(overrides: Partial<Quote> = {}): Quote {
  return {
    quote_id: 'q1',
    book_version_id: 'v1',
    chapter_id: 'c1',
    chapter_ordinal: 0,
    start_cp: 10,
    end_cp: 16,
    text: '雨停了。',
    delimited_text: '「雨停了。」',
    delimiter: 'corner_bracket',
    opening: '「',
    closing: '」',
    nesting_depth: 0,
    parent_quote_id: null,
    kind_hint: null,
    scanner_version: 'quote-scan-1',
    normalized: false,
    ...overrides,
  }
}

export function gapFixture(id: string): GapOut {
  return {
    gap_id: id,
    book_version_id: 'v1',
    left_quote_id: null,
    right_quote_id: 'q1',
    start_cp: 0,
    end_cp: 10,
    narration: '少女合上伞。',
    paragraph_count: 1,
    decision: 'UNCERTAIN',
  }
}

export function jobFixture(overrides: Partial<JobDetailOut>): JobDetailOut {
  return {
    id: 'j1',
    kind: 'INFERENCE',
    purpose: null,
    state: 'COMPLETED',
    book_id: 'b1',
    book_version_id: 'v1',
    progress: null,
    checkpoint: null,
    last_error: null,
    windows: [],
    remaining_windows: 0,
    windows_total: 0,
    calls: 0,
    cached_windows: 0,
    unknown_usage_runs: 0,
    usage: {},
    created_at: createdAt,
    updated_at: createdAt,
    ...overrides,
  }
}
