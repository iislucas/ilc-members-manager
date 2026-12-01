import { SearchableSet } from './searchable-set';

interface TestEntry {
  id: string;
  name: string;
}

describe('SearchableSet', () => {
  let searchableSet: SearchableSet<'id', TestEntry>;

  beforeEach(() => {
    searchableSet = new SearchableSet<'id', TestEntry>(['name'], 'id');
  });

  it('should initialize with empty entries', () => {
    expect(searchableSet.entries()).toEqual([]);
    expect(searchableSet.uniqueEntries()).toEqual([]);
    expect(searchableSet.duplicateEntries()).toEqual([]);
  });

  it('should handle entries without duplicates', () => {
    const entries = [
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
    ];
    searchableSet.setEntries(entries);

    expect(searchableSet.entries().length).toBe(2);
    expect(searchableSet.uniqueEntries().length).toBe(2);
    expect(searchableSet.duplicateEntries().length).toBe(0);
  });

  it('should identify duplicate IDs while keeping the latest entry in uniqueEntries', () => {
    const entries = [
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
      { id: '1', name: 'Alice Duplicate' }, // Duplicate ID '1'
    ];
    searchableSet.setEntries(entries);

    expect(searchableSet.entries().length).toBe(3);

    // uniqueEntries deduplicates by keeping the latest entry (in this case Alice Duplicate, which appeared later without timestamps)
    expect(searchableSet.uniqueEntries().length).toBe(2);
    const uniqueIds = searchableSet.uniqueEntries().map(e => e.id);
    expect(uniqueIds).toContain('1');
    expect(uniqueIds).toContain('2');
    expect(searchableSet.uniqueEntries().find(e => e.id === '1')?.name).toBe('Alice Duplicate');

    // duplicateEntries should contain ALL entries sharing a duplicated ID
    expect(searchableSet.duplicateEntries().length).toBe(2);
    expect(searchableSet.duplicateEntries()[0].id).toBe('1');
    expect(searchableSet.duplicateEntries()[1].id).toBe('1');
  });

  it('should resolve duplicates by lastUpdated timestamp when available', () => {
    interface VersionedTestEntry extends TestEntry {
      lastUpdated?: string;
      localUpdatedAt?: string;
    }
    const versionedSet = new SearchableSet<'id', VersionedTestEntry>(['name'], 'id');
    const entries: VersionedTestEntry[] = [
      { id: '1', name: 'Alice New', lastUpdated: '2026-03-01T12:00:00.000Z' },
      { id: '1', name: 'Alice Old', lastUpdated: '2026-01-01T12:00:00.000Z' },
      { id: '2', name: 'Bob', lastUpdated: '2026-02-01T12:00:00.000Z' },
    ];
    versionedSet.setEntries(entries);

    expect(versionedSet.uniqueEntries().length).toBe(2);
    expect(versionedSet.uniqueEntries().find(e => e.id === '1')?.name).toBe('Alice New');
  });

  it('should prioritize localUpdatedAt over lastUpdated for local optimistic edits', () => {
    interface VersionedTestEntry extends TestEntry {
      lastUpdated?: string;
      localUpdatedAt?: string;
    }
    const versionedSet = new SearchableSet<'id', VersionedTestEntry>(['name'], 'id');
    const entries: VersionedTestEntry[] = [
      { id: '1', name: 'Alice Server', lastUpdated: '2026-03-01T12:00:00.000Z' },
      { id: '1', name: 'Alice Local Edit', lastUpdated: '2026-03-01T12:00:00.000Z', localUpdatedAt: '2026-03-01T12:05:00.000Z' },
    ];
    versionedSet.setEntries(entries);

    expect(versionedSet.uniqueEntries().length).toBe(1);
    expect(versionedSet.uniqueEntries()[0].name).toBe('Alice Local Edit');
  });

  it('should return unique entries on empty search', () => {
    const entries = [
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
      { id: '1', name: 'Alice Duplicate' },
    ];
    searchableSet.setEntries(entries);

    const results = searchableSet.search('');
    expect(results.length).toBe(2);
    expect(results.map(r => r.id).sort()).toEqual(['1', '2']);
  });

  it('Setting the entries should result in the set going from false to true', () => {
    const entries = [
      { id: '1', name: 'Alice' },
      { id: '2', name: 'Bob' },
      { id: '1', name: 'Alice Duplicate' },
    ];
    expect(searchableSet.loaded()).toBe(false);
    searchableSet.setEntries(entries);
    expect(searchableSet.loaded()).toBe(true);
  });

  it('should perform search only on deduplicated unique entries', () => {
    const entries = [
      { id: '1', name: 'Alice Original' },
      { id: '2', name: 'Bob' },
      { id: '1', name: 'Alice Duplicate' },
    ];
    searchableSet.setEntries(entries);

    // Searching for 'Alice' matches the deduplicated unique record 'Alice Duplicate'
    const resultsAlice = searchableSet.search('Alice');
    expect(resultsAlice.length).toBe(1);
    expect(resultsAlice[0].name).toBe('Alice Duplicate');

    // Searching for 'Bob' should work
    const resultsBob = searchableSet.search('Bob');
    expect(resultsBob.length).toBe(1);
    expect(resultsBob[0].name).toBe('Bob');
  });

  it('should search within array fields', () => {
    interface TagEntry {
      id: string;
      name: string;
      tags: string[];
    }
    const tagSet = new SearchableSet<'id', TagEntry>(['name', 'tags'], 'id');
    const entries = [
      { id: '1', name: 'Alice', tags: ['expert', 'guru'] },
      { id: '2', name: 'Bob', tags: ['novice'] },
      { id: '3', name: 'Charlie', tags: ['expert'] },
    ];
    tagSet.setEntries(entries);

    const checkSearch = (term: string, expectedCount: number) => {
      const results = tagSet.search(term);
      expect(results.length).toBe(expectedCount);
    };

    checkSearch('expert', 2);
    checkSearch('guru', 1);
    checkSearch('novice', 1);
  });

  it('should use strict substring matching for purely numeric search terms when strictDigits is enabled', () => {
    const entries = [
      { id: '123', name: 'Alice' },
      { id: '456', name: 'Bob' },
      { id: '1234', name: 'Charlie' },
      { id: '789', name: 'Dana' },
    ];
    searchableSet.setEntries(entries);

    const opts = { strictDigits: true };

    // '123' should match '123' and '1234' by substring
    const results123 = searchableSet.search('123', opts);
    expect(results123.length).toBe(2);
    expect(results123.map((r) => r.id).sort()).toEqual(['123', '1234']);

    // '456' should match exactly one entry
    const results456 = searchableSet.search('456', opts);
    expect(results456.length).toBe(1);
    expect(results456[0].id).toBe('456');

    // '99' should match nothing
    const results99 = searchableSet.search('99', opts);
    expect(results99.length).toBe(0);
  });

  it('should NOT use strictDigits behaviour when the option is not set', () => {
    const entries = [
      { id: '123', name: 'Alice' },
      { id: '456', name: 'Bob' },
      { id: '1234', name: 'Charlie' },
    ];
    searchableSet.setEntries(entries);

    // Without strictDigits, numeric terms go through MiniSearch (fuzzy/prefix).
    // MiniSearch indexes the 'name' field, not IDs, so '123' won't find
    // anything useful — the important thing is it doesn't crash and doesn't
    // use the substring path.
    const results = searchableSet.search('123');
    // MiniSearch won't match any names, so we expect 0 results.
    expect(results.length).toBe(0);
  });

  it('should combine strict digit matching on ID with fuzzy matching on remaining text', () => {
    const entries = [
      { id: '123', name: 'Alice' },
      { id: '456', name: 'Alice' },
      { id: '1234', name: 'Bob' },
      { id: '789', name: 'Charlie' },
    ];
    searchableSet.setEntries(entries);

    const opts = { strictDigits: true };

    // '123 Alice' should require ID to contain '123' AND name to fuzzy-match 'Alice'.
    // Only id='123' name='Alice' should match (id='1234' has name='Bob').
    const results = searchableSet.search('123 Alice', opts);
    expect(results.length).toBe(1);
    expect(results[0].id).toBe('123');

    // '456 Alice' should match only id='456' name='Alice'.
    const results2 = searchableSet.search('456 Alice', opts);
    expect(results2.length).toBe(1);
    expect(results2[0].id).toBe('456');

    // '123 Bob' should match only id='1234' name='Bob'.
    const results3 = searchableSet.search('123 Bob', opts);
    expect(results3.length).toBe(1);
    expect(results3[0].id).toBe('1234');

    // '99 Alice' should match nothing (no ID contains '99').
    const results4 = searchableSet.search('99 Alice', opts);
    expect(results4.length).toBe(0);
  });

  describe('interpretQuotesAsStrict', () => {
    const opts = { interpretQuotesAsStrict: true };

    it('should require quoted substrings to appear in at least one searchable field', () => {
      const entries = [
        { id: 'a1', name: 'Alice Smith' },
        { id: 'a2', name: 'Alice Johnson' },
        { id: 'b1', name: 'Bob Smith' },
      ];
      searchableSet.setEntries(entries);

      // Only "Smith" as a strict filter — should return entries that contain "Smith".
      const results = searchableSet.search('"Smith"', opts);
      expect(results.length).toBe(2);
      expect(results.map((r) => r.id).sort()).toEqual(['a1', 'b1']);
    });

    it('should combine quoted strict matching with fuzzy search for unquoted text', () => {
      const entries = [
        { id: 'a1', name: 'Alice Smith' },
        { id: 'a2', name: 'Alice Johnson' },
        { id: 'b1', name: 'Bob Smith' },
      ];
      searchableSet.setEntries(entries);

      // Fuzzy "Alice" + strict "Smith" — should only match Alice Smith.
      const results = searchableSet.search('Alice "Smith"', opts);
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('a1');
    });

    it('should handle multiple quoted substrings', () => {
      const entries = [
        { id: 'a1', name: 'Alice Marie Smith' },
        { id: 'a2', name: 'Alice Smith' },
        { id: 'b1', name: 'Bob Marie Johnson' },
      ];
      searchableSet.setEntries(entries);

      // Both "Alice" and "Marie" required.
      const results = searchableSet.search('"Alice" "Marie"', opts);
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('a1');
    });

    it('should match quoted substrings in array fields', () => {
      interface TagEntry {
        id: string;
        name: string;
        tags: string[];
      }
      const tagSet = new SearchableSet<'id', TagEntry>(
        ['name', 'tags'],
        'id',
      );
      const entries = [
        { id: '1', name: 'Alice', tags: ['expert', 'guru'] },
        { id: '2', name: 'Bob', tags: ['novice'] },
        { id: '3', name: 'Charlie', tags: ['expert'] },
      ];
      tagSet.setEntries(entries);

      const results = tagSet.search('"expert"', opts);
      expect(results.length).toBe(2);
      expect(results.map((r) => r.id).sort()).toEqual(['1', '3']);
    });

    it('should be case-insensitive for quoted substrings', () => {
      const entries = [
        { id: 'a1', name: 'Alice Smith' },
        { id: 'b1', name: 'Bob Jones' },
      ];
      searchableSet.setEntries(entries);

      const results = searchableSet.search('"smith"', opts);
      expect(results.length).toBe(1);
      expect(results[0].id).toBe('a1');
    });

    it('should NOT fuzzy-match quoted substrings (e.g. "Chin" must not match "Chan")', () => {
      const entries = [
        { id: '1', name: 'Sam Chin' },
        { id: '2', name: 'Michael James Chan' },
        { id: '3', name: 'Li Chin Wei' },
      ];
      searchableSet.setEntries(entries);

      // "Chin" is strict — should only match names containing "Chin",
      // NOT "Chan" (which MiniSearch would fuzzy-match).
      const results = searchableSet.search('"Chin"', opts);
      expect(results.length).toBe(2);
      expect(results.map((r) => r.id).sort()).toEqual(['1', '3']);
    });
  });

  describe('upsert and delete operations', () => {
    it('should upsert new and existing entries', () => {
      searchableSet.setEntries([{ id: '1', name: 'Alice' }]);
      expect(searchableSet.entries().length).toBe(1);

      // Update existing
      searchableSet.upsert({ id: '1', name: 'Alice Updated' });
      expect(searchableSet.entries().length).toBe(1);
      expect(searchableSet.get('1')?.name).toBe('Alice Updated');

      // Insert new
      searchableSet.upsert({ id: '2', name: 'Bob' });
      expect(searchableSet.entries().length).toBe(2);
      expect(searchableSet.get('2')?.name).toBe('Bob');
    });

    it('should upsert multiple entries in a single batch update', () => {
      searchableSet.setEntries([
        { id: '1', name: 'Alice' },
        { id: '2', name: 'Bob' },
        { id: '3', name: 'Charlie' },
      ]);
      expect(searchableSet.entries().length).toBe(3);

      searchableSet.upsertMany([
        { id: '2', name: 'Bob Updated' },
        { id: '3', name: 'Charlie Updated' },
        { id: '4', name: 'Diana' },
      ]);

      expect(searchableSet.entries().length).toBe(4);
      expect(searchableSet.get('1')?.name).toBe('Alice');
      expect(searchableSet.get('2')?.name).toBe('Bob Updated');
      expect(searchableSet.get('3')?.name).toBe('Charlie Updated');
      expect(searchableSet.get('4')?.name).toBe('Diana');
    });

    it('should handle empty array in upsertMany gracefully', () => {
      searchableSet.setEntries([{ id: '1', name: 'Alice' }]);
      searchableSet.upsertMany([]);
      expect(searchableSet.entries().length).toBe(1);
    });

    it('should delete entry by ID', () => {
      searchableSet.setEntries([
        { id: '1', name: 'Alice' },
        { id: '2', name: 'Bob' },
      ]);
      expect(searchableSet.entries().length).toBe(2);

      searchableSet.delete('1');
      expect(searchableSet.entries().length).toBe(1);
      expect(searchableSet.get('1')).toBeUndefined();
      expect(searchableSet.get('2')?.name).toBe('Bob');
    });
  });

  describe('structured ID and email priority ranking', () => {
    it('lists exact instructor ID first, then prefix/substring IDs, then fuzzy/related hits when prioritizeDigitsAsId is enabled', () => {
      interface InstructorItem {
        instructorId: string;
        name: string;
        publicPhone?: string;
      }
      const instSet = new SearchableSet<'instructorId', InstructorItem>(
        ['instructorId', 'name', 'publicPhone'],
        'instructorId',
        [
          { instructorId: '121', name: 'Chris Newell' },
          { instructorId: '14', name: 'David May' },
          { instructorId: '21', name: 'Other Instructor' },
          { instructorId: '1', name: 'Sam Chin' },
          { instructorId: '183', name: 'Rene Aschenbrenner' },
          { instructorId: '184', name: 'Nearby Edit Distance', publicPhone: '183' },
        ],
      );

      // Typing "1": exact match "1" MUST come first, then prefix ("14", "121", "183", "184"), then substring ("21")
      const res1 = instSet.search('1', { prioritizeDigitsAsId: true });
      expect(res1[0].instructorId).toBe('1');
      expect(res1.slice(1, 5).map((r) => r.instructorId)).toEqual(['14', '121', '183', '184']);
      expect(res1[5].instructorId).toBe('21');

      // Typing "183": exact match "183" comes first, followed by fuzzy / related match ("184" with phone "183")
      const res183 = instSet.search('183', { prioritizeDigitsAsId: true });
      expect(res183[0].instructorId).toBe('183');
      expect(res183.map((r) => r.instructorId)).toContain('184');
    });

    it('ranks exact ID first even when strictDigits is enabled', () => {
      const instSet = new SearchableSet<'instructorId', { instructorId: string; name: string }>(
        ['instructorId', 'name'],
        'instructorId',
        [
          { instructorId: '121', name: 'Chris' },
          { instructorId: '21', name: 'Bob' },
          { instructorId: '1', name: 'Sam Chin' },
          { instructorId: '14', name: 'David' },
        ],
      );
      const res = instSet.search('1', { strictDigits: true });
      expect(res.map((r) => r.instructorId)).toEqual(['1', '14', '121', '21']);
    });

    it('prioritizes exact then prefix Member ID matches ahead of fuzzy matches', () => {
      interface MemberItem {
        docId: string;
        memberId: string;
        name: string;
        emails: string[];
      }
      const memberSet = new SearchableSet<'docId', MemberItem>(
        ['memberId', 'name', 'emails'],
        'docId',
        [
          { docId: 'd1', memberId: 'FR190', name: 'Alice Prefix', emails: ['alice@example.com'] },
          { docId: 'd2', memberId: 'FR18', name: 'Fuzzy FR18', emails: ['bob@example.com'] },
          { docId: 'd3', memberId: 'FR19', name: 'Julien Ducatel', emails: ['julien@example.com'] },
          { docId: 'd4', memberId: 'FR191', name: 'Claire Prefix', emails: ['claire@example.com'] },
        ],
      );

      const res = memberSet.search('fr19');
      expect(res[0].memberId).toBe('FR19');
      expect(res.slice(1, 3).map((r) => r.memberId)).toEqual(['FR190', 'FR191']);
    });

    it('prioritizes exact then prefix then substring email matches ahead of domain fuzzy matches', () => {
      interface MemberItem {
        docId: string;
        memberId: string;
        name: string;
        emails: string[];
        publicEmail?: string;
      }
      const memberSet = new SearchableSet<'docId', MemberItem>(
        ['memberId', 'name', 'emails', 'publicEmail'],
        'docId',
        [
          { docId: 'd1', memberId: 'AT1', name: 'Other GMX User', emails: ['someone@gmx.at'] },
          { docId: 'd2', memberId: 'AT2', name: 'Prefix Match', emails: ['yo_ray@gmx.at.backup'] },
          { docId: 'd3', memberId: 'AT9', name: 'Rene Aschenbrenner', emails: ['yo_ray@gmx.at'] },
          { docId: 'd4', memberId: 'US1', name: 'Public Email Match', emails: ['private@example.com'], publicEmail: 'info+yo_ray@gmx.at' },
        ],
      );

      const res = memberSet.search('yo_ray@gmx.at');
      expect(res[0].memberId).toBe('AT9');
      expect(res[1].memberId).toBe('AT2');
      expect(res[2].memberId).toBe('US1');
      // Fuzzy domain hit ('someone@gmx.at') still appears after the strong email matches
      expect(res.map((r) => r.memberId)).toContain('AT1');
      expect(res.findIndex((r) => r.memberId === 'AT1')).toBeGreaterThan(2);
    });
  });
});

