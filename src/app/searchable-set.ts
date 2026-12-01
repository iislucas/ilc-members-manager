import { computed, signal } from '@angular/core';
import MiniSearch from 'minisearch';

export type SearchOptions = {
  /** When true, purely numeric search terms use strict ID substring matching
   * instead of MiniSearch fuzzy search (exact match first, then prefix/substring). */
  strictDigits?: boolean; // default: false
  /** When true, purely numeric queries list exact ID matches first (then prefix
   * and substring ID matches) ahead of MiniSearch fuzzy / related results. */
  prioritizeDigitsAsId?: boolean; // default: false
  /** When true, substrings wrapped in double quotes (e.g. "foo") are required
   * to appear as a case-insensitive substring in at least one searchable field. */
  interpretQuotesAsStrict?: boolean; // default: true
  /** Optional explicit field names holding structured Member IDs (e.g. ['memberId']). */
  memberIdFields?: string[];
  /** Optional explicit field names holding email addresses (e.g. ['emails', 'publicEmail']). */
  emailFields?: string[];
};

const MEMBER_ID_QUERY_RE = /^[a-z]{2}\d+[a-z0-9-]*$/i;
const DIGITS_ONLY_QUERY_RE = /^\d+$/;
const DEFAULT_EMAIL_FIELD_NAMES = new Set(['emails', 'publicEmail', 'email', 'customerEmail']);

function extractFieldStrings(entry: Record<string, unknown>, fields: readonly string[]): string[] {
  const out: string[] = [];
  for (const field of fields) {
    const val = entry[field];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) out.push(trimmed);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          const trimmed = item.trim();
          if (trimmed) out.push(trimmed);
        }
      }
    }
  }
  return out;
}

function compareNaturalIdStrings(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Computes a structured-query priority tier for an entry:
 *   0 = exact match
 *   1 = prefix match
 *   2 = substring match
 *   3 = no direct structured match (e.g. fuzzy / related hit)
 *
 * Returns `null` when the query is not a structured digits/Member-ID/email query
 * for the given field configuration.
 */
export function structuredSearchMatchTier(
  entry: Record<string, unknown>,
  rawTerm: string,
  config: {
    idField?: string;
    digitIdFields?: readonly string[];
    memberIdFields?: readonly string[];
    emailFields?: readonly string[];
    matchDigits?: boolean;
  },
): number | null {
  const trimmed = (rawTerm || '').trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();

  // 1. Email query (contains '@')
  if (trimmed.includes('@') && config.emailFields && config.emailFields.length > 0) {
    const values = extractFieldStrings(entry, config.emailFields).map((v) => v.toLowerCase());
    if (values.some((v) => v === lower)) return 0;
    if (values.some((v) => v.startsWith(lower))) return 1;
    if (values.some((v) => v.includes(lower))) return 2;
    return 3;
  }

  // 2. Member ID formatted query (e.g., FR19, US1, AT9)
  if (MEMBER_ID_QUERY_RE.test(trimmed) && config.memberIdFields && config.memberIdFields.length > 0) {
    const values = extractFieldStrings(entry, config.memberIdFields).map((v) => v.toLowerCase());
    if (values.some((v) => v === lower)) return 0;
    if (values.some((v) => v.startsWith(lower))) return 1;
    if (values.some((v) => v.includes(lower))) return 2;
    return 3;
  }

  // 3. Digits-only query (e.g., instructor ID "1", "56", "183")
  if (config.matchDigits && DIGITS_ONLY_QUERY_RE.test(trimmed)) {
    const fields =
      config.digitIdFields && config.digitIdFields.length > 0
        ? config.digitIdFields
        : config.idField
          ? [config.idField]
          : [];
    if (fields.length > 0) {
      const values = extractFieldStrings(entry, fields);
      if (values.some((v) => v === trimmed)) return 0;
      if (values.some((v) => v.startsWith(trimmed))) return 1;
      if (values.some((v) => v.includes(trimmed))) return 2;
      return 3;
    }
  }

  return null;
}

// TODO: add caching of the memberset in localstorage? Or indexDB?
export class SearchableSet<
  ID extends string,
  T extends { [key in ID]: string },
> {
  // A signal to hold the state of the members list.
  private state = signal<{
    entries: T[];
    loading: boolean;
    error: string | null;
  }>({
    entries: [],
    loading: true,
    error: null,
  });

  // Expose computed signals for easy access in components.
  entries = computed(() => this.state().entries);
  loading = computed(() => this.state().loading);
  error = computed(() => this.state().error);
  loaded = computed(() => !this.loading() && this.error() === null);

  uniqueEntries = computed(() => {
    const entries = this.entries();
    const map = new Map<string, T>();
    for (const entry of entries) {
      const id = entry[this.idField];
      if (!id) continue;
      const existing = map.get(id);
      if (!existing) {
        map.set(id, entry);
      } else {
        // If duplicate ID exists, keep the one with the latest lastUpdated timestamp.
        const existingTime = this.getEntryTimestamp(existing);
        const entryTime = this.getEntryTimestamp(entry);
        if (entryTime >= existingTime) {
          map.set(id, entry);
        }
      }
    }
    return Array.from(map.values());
  });

  private getEntryTimestamp(entry: T): number {
    const raw =
      (entry as Record<string, unknown>)['localUpdatedAt'] ??
      (entry as Record<string, unknown>)['lastUpdated'];
    if (!raw) return 0;
    if (typeof (raw as { toDate?: () => Date }).toDate === 'function') {
      return (raw as { toDate: () => Date }).toDate().getTime();
    }
    if (typeof (raw as { toMillis?: () => number }).toMillis === 'function') {
      return (raw as { toMillis: () => number }).toMillis();
    }
    const parsed = new Date(raw as string | number).getTime();
    return isNaN(parsed) ? 0 : parsed;
  }

  private duplicateIds = computed(() => {
    const entries = this.entries();
    const seen = new Set<string>();
    const dups = new Set<string>();
    for (const entry of entries) {
      const id = entry[this.idField];
      if (!id) continue;
      if (seen.has(id)) {
        dups.add(id);
      }
      seen.add(id);
    }
    return dups;
  });

  duplicateEntries = computed(() => {
    const entries = this.entries();
    const dups = [];
    const duplicateIds = this.duplicateIds();
    for (const entry of entries) {
      if (duplicateIds.has(entry[this.idField])) {
        dups.push(entry);
      }
    }
    return dups;
  });

  missingIdEntries = computed(() => {
    const entries = this.entries();
    const missing = [];
    for (const entry of entries) {
      if (!entry[this.idField]) {
        missing.push(entry);
      }
    }
    return missing;
  });

  constructor(
    public fieldsToSearch: string[],
    public idField: ID,
    entries?: T[],
  ) {
    if (entries) {
      this.setEntries(entries);
    }
  }

  private membersMiniSearch = computed(() => {
    const miniSearch = new MiniSearch<T>({
      fields: this.fieldsToSearch,
      storeFields: [this.idField],
      idField: this.idField as string,
    });
    const entries = this.uniqueEntries();
    miniSearch.addAll(entries);
    return miniSearch;
  });

  public entriesMap = computed(() => {
    const map = new Map<string, T>();
    for (const e of this.uniqueEntries()) {
      map.set(e[this.idField], e);
    }
    return map;
  });

  get(id: string): T | undefined {
    return this.entriesMap().get(id);
  }

  setEntries(entries: T[]) {
    this.state.update((state) => ({ ...state, entries, loading: false, error: null }));
  }

  /**
   * Insert or replace a single entry (matched by its id field), leaving all
   * other entries untouched. Used for optimistic local updates so a reactive
   * view reflects a write immediately, without waiting for the next snapshot
   * (important when the entry is backed by a denormalized mirror that only
   * refreshes via a Cloud Function).
   */
  upsert(entry: T) {
    this.state.update((state) => {
      const id = entry[this.idField];
      const idx = state.entries.findIndex((e) => e[this.idField] === id);
      const entries =
        idx >= 0
          ? [...state.entries.slice(0, idx), entry, ...state.entries.slice(idx + 1)]
          : [...state.entries, entry];
      return { ...state, entries };
    });
  }

  /**
   * Insert or replace multiple entries (matched by its id field), leaving all
   * other entries untouched. Used for optimistic local updates when multiple
   * records are modified in a batch.
   */
  upsertMany(newEntries: T[]) {
    if (!newEntries || newEntries.length === 0) return;
    this.state.update((state) => {
      const entryMap = new Map(newEntries.map((e) => [e[this.idField], e]));
      const updatedList: T[] = [];
      const seenIds = new Set<string>();

      for (const e of state.entries) {
        const id = e[this.idField];
        if (entryMap.has(id)) {
          updatedList.push(entryMap.get(id)!);
          seenIds.add(id);
        } else {
          updatedList.push(e);
        }
      }

      for (const e of newEntries) {
        const id = e[this.idField];
        if (!seenIds.has(id)) {
          updatedList.push(e);
        }
      }

      return { ...state, entries: updatedList };
    });
  }

  /**
   * Remove a single entry (matched by its id field) from the set.
   */
  delete(id: string): void | Promise<void> {
    this.state.update((state) => {
      const entries = state.entries.filter((e) => e[this.idField] !== id);
      return { ...state, entries };
    });
  }

  /**
   * Synchronously removes an entry from memory.
   */
  remove(id: string): void {
    this.delete(id);
  }

  setError(error: string) {
    this.state.update((state) => ({ ...state, error, loading: false }));
  }

  private resolveMemberIdFields(opts: SearchOptions): string[] {
    if (opts.memberIdFields) return opts.memberIdFields;
    const fields: string[] = [];
    if (this.idField === 'memberId' || this.fieldsToSearch.includes('memberId')) {
      fields.push('memberId');
    }
    return fields;
  }

  private resolveEmailFields(opts: SearchOptions): string[] {
    if (opts.emailFields) return opts.emailFields;
    return this.fieldsToSearch.filter((f) => DEFAULT_EMAIL_FIELD_NAMES.has(f));
  }

  private resolveDigitIdFields(): string[] {
    const fields: string[] = [this.idField as string];
    if (this.fieldsToSearch.includes('instructorId') && !fields.includes('instructorId')) {
      fields.push('instructorId');
    }
    return fields;
  }

  private rankStructuredFirst(
    allUnique: T[],
    fuzzyResults: T[],
    trimmed: string,
    fields: readonly string[],
    caseInsensitive: boolean,
  ): T[] {
    const target = caseInsensitive ? trimmed.toLowerCase() : trimmed;
    const exact: Array<{ entry: T; key: string }> = [];
    const prefix: Array<{ entry: T; key: string }> = [];
    const substring: Array<{ entry: T; key: string }> = [];

    for (const entry of allUnique) {
      const rawVals = extractFieldStrings(entry as Record<string, unknown>, fields);
      if (rawVals.length === 0) continue;
      let bestTier = 3;
      let bestVal = rawVals[0];
      for (const rawVal of rawVals) {
        const cmp = caseInsensitive ? rawVal.toLowerCase() : rawVal;
        if (cmp === target) {
          bestTier = 0;
          bestVal = rawVal;
          break;
        }
        if (cmp.startsWith(target) && bestTier > 1) {
          bestTier = 1;
          bestVal = rawVal;
        } else if (cmp.includes(target) && bestTier > 2) {
          bestTier = 2;
          bestVal = rawVal;
        }
      }
      if (bestTier === 0) exact.push({ entry, key: bestVal });
      else if (bestTier === 1) prefix.push({ entry, key: bestVal });
      else if (bestTier === 2) substring.push({ entry, key: bestVal });
    }

    exact.sort((a, b) => compareNaturalIdStrings(a.key, b.key));
    prefix.sort((a, b) => compareNaturalIdStrings(a.key, b.key));
    substring.sort((a, b) => compareNaturalIdStrings(a.key, b.key));

    const combined: T[] = [];
    const seen = new Set<string>();
    const append = (list: T[]) => {
      for (const entry of list) {
        const id = entry[this.idField];
        if (seen.has(id)) continue;
        seen.add(id);
        combined.push(entry);
      }
    };

    append(exact.map((x) => x.entry));
    append(prefix.map((x) => x.entry));
    append(substring.map((x) => x.entry));
    append(fuzzyResults);
    return combined;
  }

  search(term: string, options: SearchOptions = { strictDigits: false, interpretQuotesAsStrict: true }): T[] {
    if (!term) {
      return this.uniqueEntries();
    }

    const opts = options ?? {};

    let requiredIdSubstrings: string[] = [];
    let requiredFieldSubstrings: string[] = [];
    let fuzzyTerm = term;

    // When interpretQuotesAsStrict is enabled, extract "quoted" substrings
    // and require each as a case-insensitive match across the searchable fields.
    if (opts.interpretQuotesAsStrict) {
      requiredFieldSubstrings = [...fuzzyTerm.matchAll(/"([^"]+)"/g)].map(
        (m) => m[1].toLowerCase(),
      );
      fuzzyTerm = fuzzyTerm.replace(/"[^"]*"/g, '').trim();
    }

    // When strictDigits is enabled, extract purely-numeric tokens and require
    // each as a strict substring match on the ID field.
    if (opts.strictDigits) {
      const tokens = fuzzyTerm.split(/\s+/);
      const digitTokens = tokens.filter((t) => /^\d+$/.test(t));
      const nonDigitTokens = tokens.filter((t) => !/^\d+$/.test(t));
      requiredIdSubstrings = digitTokens;
      fuzzyTerm = nonDigitTokens.join(' ').trim();
    }

    // Start with MiniSearch results for the remaining fuzzy portion, or all
    // entries if there's nothing left for MiniSearch.
    let entries: T[];
    const trimmedFuzzy = fuzzyTerm.trim();
    if (trimmedFuzzy) {
      const results = this.membersMiniSearch().search(trimmedFuzzy, {
        fuzzy: 0.2,
        prefix: true,
      });
      const fuzzyEntries = results.map((result) => this.get(result.id)!).filter(Boolean);

      const emailFields = this.resolveEmailFields(opts);
      const memberIdFields = this.resolveMemberIdFields(opts);

      if (trimmedFuzzy.includes('@') && emailFields.length > 0) {
        // Email query: list exact -> prefix -> substring email matches first, then fuzzy results.
        entries = this.rankStructuredFirst(
          this.uniqueEntries(),
          fuzzyEntries,
          trimmedFuzzy,
          emailFields,
          true,
        );
      } else if (MEMBER_ID_QUERY_RE.test(trimmedFuzzy) && memberIdFields.length > 0) {
        // Member ID query (e.g. "FR19", "AT9", "US1"): list exact -> prefix -> substring member IDs first.
        entries = this.rankStructuredFirst(
          this.uniqueEntries(),
          fuzzyEntries,
          trimmedFuzzy,
          memberIdFields,
          true,
        );
      } else if (opts.prioritizeDigitsAsId && DIGITS_ONLY_QUERY_RE.test(trimmedFuzzy)) {
        // Digits-only ID query (e.g. instructor ID "1", "56", "183"): list exact -> prefix -> substring IDs
        // first before fuzzy / nearby edit-distance and related terms matches.
        entries = this.rankStructuredFirst(
          this.uniqueEntries(),
          fuzzyEntries,
          trimmedFuzzy,
          this.resolveDigitIdFields(),
          false,
        );
      } else {
        entries = fuzzyEntries;
      }
    } else {
      entries = this.uniqueEntries();
    }

    // Filter by required ID substrings (from numeric tokens when strictDigits is true),
    // ranking exact ID matches first, then prefix, then substring.
    if (requiredIdSubstrings.length > 0) {
      entries = entries.filter((entry) =>
        requiredIdSubstrings.every((sub) => entry[this.idField].includes(sub)),
      );
      if (requiredIdSubstrings.length === 1) {
        const sub = requiredIdSubstrings[0];
        entries = [...entries].sort((a, b) => {
          const idA = a[this.idField];
          const idB = b[this.idField];
          const tierA = idA === sub ? 0 : idA.startsWith(sub) ? 1 : 2;
          const tierB = idB === sub ? 0 : idB.startsWith(sub) ? 1 : 2;
          if (tierA !== tierB) return tierA - tierB;
          return compareNaturalIdStrings(idA, idB);
        });
      }
    }

    // Filter by required field substrings (from quoted terms).
    if (requiredFieldSubstrings.length > 0) {
      const allFields = [this.idField as string, ...this.fieldsToSearch];
      entries = entries.filter((entry) =>
        requiredFieldSubstrings.every((sub) =>
          allFields.some((field) => {
            const val = (entry as Record<string, unknown>)[field];
            if (typeof val === 'string') {
              return val.toLowerCase().includes(sub);
            }
            if (Array.isArray(val)) {
              return val.some(
                (v) => typeof v === 'string' && v.toLowerCase().includes(sub),
              );
            }
            return false;
          }),
        ),
      );
    }

    return entries;
  }
}
