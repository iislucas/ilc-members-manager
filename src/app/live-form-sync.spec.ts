import { describe, it, expect, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { createLiveFormSync } from './live-form-sync';

interface SampleDoc {
  docId: string;
  name: string;
  notes: string;
}

describe('createLiveFormSync', () => {
  it('applies initial entity and auto-applies remote updates while pristine', () => {
    const source = signal<SampleDoc | null>({
      docId: 'doc-1',
      name: 'Alice',
      notes: 'v1',
    });
    const formModel = signal<SampleDoc>({ docId: '', name: '', notes: '' });
    const isDirty = signal(false);
    const isSaving = signal(false);

    const handle = TestBed.runInInjectionContext(() =>
      createLiveFormSync<SampleDoc>({
        source,
        getId: (d) => d.docId,
        hasLocalEdits: () => isDirty(),
        isSaving,
        apply: (d) => formModel.set(d),
        currentModel: () => formModel(),
      }),
    );

    TestBed.flushEffects();
    expect(formModel()).toEqual({ docId: 'doc-1', name: 'Alice', notes: 'v1' });
    expect(handle.remoteUpdateAvailable()).toBe(false);

    // Remote update arrives while pristine -> auto-applied
    source.set({ docId: 'doc-1', name: 'Alice Updated', notes: 'v2' });
    TestBed.flushEffects();
    expect(formModel()).toEqual({ docId: 'doc-1', name: 'Alice Updated', notes: 'v2' });
    expect(handle.remoteUpdateAvailable()).toBe(false);
  });

  it('preserves local edits and raises remoteUpdateAvailable when dirty, then applies on applyLatest()', () => {
    const source = signal<SampleDoc | null>({
      docId: 'doc-1',
      name: 'Alice',
      notes: 'v1',
    });
    const formModel = signal<SampleDoc>({ docId: '', name: '', notes: '' });
    const isSaving = signal(false);

    const handle = TestBed.runInInjectionContext(() =>
      createLiveFormSync<SampleDoc>({
        source,
        getId: (d) => d.docId,
        hasLocalEdits: (base) => formModel().notes !== base.notes,
        isSaving,
        apply: (d) => formModel.set(d),
        currentModel: () => formModel(),
      }),
    );

    TestBed.flushEffects();

    // User makes a local edit
    formModel.set({ docId: 'doc-1', name: 'Alice', notes: 'my local draft' });

    // Remote update arrives for the same entity
    source.set({ docId: 'doc-1', name: 'Alice Remote', notes: 'v2' });
    TestBed.flushEffects();

    expect(formModel().notes).toBe('my local draft');
    expect(handle.remoteUpdateAvailable()).toBe(true);

    // Dismissing hides banner without discarding draft
    handle.dismissRemoteUpdate();
    expect(handle.remoteUpdateAvailable()).toBe(false);
    expect(formModel().notes).toBe('my local draft');

    // Another remote edit raises banner again
    source.set({ docId: 'doc-1', name: 'Alice Remote 2', notes: 'v3' });
    TestBed.flushEffects();
    expect(handle.remoteUpdateAvailable()).toBe(true);

    // Clicking Load latest applies latest remote entity and clears banner
    handle.applyLatest();
    expect(handle.remoteUpdateAvailable()).toBe(false);
    expect(formModel()).toEqual({ docId: 'doc-1', name: 'Alice Remote 2', notes: 'v3' });
  });

  it('replaces form cleanly when switching to a different entity ID even if previous was dirty', () => {
    const source = signal<SampleDoc | null>({
      docId: 'doc-1',
      name: 'Alice',
      notes: 'v1',
    });
    const formModel = signal<SampleDoc>({ docId: '', name: '', notes: '' });
    const applySpy = vi.fn((d: SampleDoc) => formModel.set(d));

    const handle = TestBed.runInInjectionContext(() =>
      createLiveFormSync<SampleDoc>({
        source,
        getId: (d) => d.docId,
        hasLocalEdits: () => true,
        isSaving: () => false,
        apply: applySpy,
        currentModel: () => formModel(),
      }),
    );

    TestBed.flushEffects();
    expect(formModel().docId).toBe('doc-1');

    source.set({ docId: 'doc-2', name: 'Bob', notes: 'fresh' });
    TestBed.flushEffects();
    expect(formModel()).toEqual({ docId: 'doc-2', name: 'Bob', notes: 'fresh' });
    expect(handle.remoteUpdateAvailable()).toBe(false);
  });
});
