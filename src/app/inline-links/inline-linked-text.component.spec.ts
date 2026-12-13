import { describe, it, expect } from 'vitest';
import { TestBed } from '@angular/core/testing';
import {
  InlineLinkedTextComponent,
  parseInlineLinks,
} from './inline-linked-text.component';

describe('parseInlineLinks & InlineLinkedTextComponent', () => {
  it('returns plain text untouched when there are no links', () => {
    expect(parseInlineLinks('Simple label without links')).toEqual([
      { kind: 'text', text: 'Simple label without links' },
    ]);
  });

  it('parses bare https URLs and strips trailing sentence punctuation', () => {
    const segs = parseInlineLinks(
      'See details at (https://app.iliqchuan.com/next-grading).',
    );
    expect(segs).toEqual([
      { kind: 'text', text: 'See details at (' },
      {
        kind: 'link',
        label: 'https://app.iliqchuan.com/next-grading',
        href: 'https://app.iliqchuan.com/next-grading',
      },
      { kind: 'text', text: ').' },
    ]);
  });

  it('parses Markdown links and rejects unsafe javascript: schemes', () => {
    const segs = parseInlineLinks(
      'Accept the [Student Waiver](https://app.iliqchuan.com/articles/post/waiver-form-media-release) and ignore [bad](javascript:alert(1)).',
    );
    expect(segs).toEqual([
      { kind: 'text', text: 'Accept the ' },
      {
        kind: 'link',
        label: 'Student Waiver',
        href: 'https://app.iliqchuan.com/articles/post/waiver-form-media-release',
      },
      { kind: 'text', text: ' and ignore [bad](javascript:alert(1)).' },
    ]);
  });

  it('renders clickable target=_blank anchors in the DOM', () => {
    TestBed.configureTestingModule({
      imports: [InlineLinkedTextComponent],
    });
    const fixture = TestBed.createComponent(InlineLinkedTextComponent);
    fixture.componentRef.setInput(
      'text',
      'I accept the [Student Waiver Form and General Media Release](https://app.iliqchuan.com/articles/post/waiver-form-media-release)',
    );
    fixture.detectChanges();

    const anchor = fixture.nativeElement.querySelector('a') as HTMLAnchorElement;
    expect(anchor).toBeTruthy();
    expect(anchor.getAttribute('href')).toBe(
      'https://app.iliqchuan.com/articles/post/waiver-form-media-release',
    );
    expect(anchor.getAttribute('target')).toBe('_blank');
    expect(anchor.getAttribute('rel')).toBe('noopener noreferrer');
    expect(anchor.textContent).toBe('Student Waiver Form and General Media Release');
  });
});
