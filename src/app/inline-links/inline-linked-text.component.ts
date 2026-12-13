/* inline-linked-text.component.ts
 *
 * Safely renders inline text containing Markdown links (`[label](url)`) and/or
 * bare `http(s)://` URLs as clickable `<a>` elements opening in a new tab,
 * without using `innerHTML`. Useful inside form question labels, hints, and
 * legends so attendees can open referenced policies/waivers without losing
 * in-progress form entries.
 */

import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

export type InlineTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'link'; label: string; href: string };

const SAFE_URL_RE = /^(?:https?:\/\/[^\s<>()]+|\/(?!\/)[^\s<>()]*)$/i;
const INLINE_TOKEN_RE =
  /\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>]+)/gi;

function isSafeHref(rawUrl: string): boolean {
  return SAFE_URL_RE.test(rawUrl.trim());
}

/**
 * Strips trailing sentence punctuation (e.g. `.`, `,`, `)`, `;`) from a bare
 * URL match while preserving balanced parentheses inside the URL itself.
 */
function splitTrailingPunctuation(rawUrl: string): { url: string; trailing: string } {
  let url = rawUrl;
  let trailing = '';

  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?'"\]]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const openCount = (url.match(/\(/g) || []).length;
      const closeCount = (url.match(/\)/g) || []).length;
      if (closeCount > openCount) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }

  return { url, trailing };
}

/**
 * Splits a plain or Markdown-inline string into safe text and link segments.
 */
export function parseInlineLinks(inputText: string): InlineTextSegment[] {
  if (!inputText) return [];

  const segments: InlineTextSegment[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === 'text') {
      prev.text += text;
    } else {
      segments.push({ kind: 'text', text });
    }
  };

  let cursor = 0;
  INLINE_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(inputText)) !== null) {
    const matchStart = match.index;
    const fullMatch = match[0];

    if (matchStart > cursor) {
      pushText(inputText.slice(cursor, matchStart));
    }

    const mdLabel = match[1];
    const mdUrl = match[2];
    const bareUrl = match[3];

    if (mdLabel !== undefined && mdUrl !== undefined) {
      const trimmedUrl = mdUrl.trim();
      if (isSafeHref(trimmedUrl)) {
        segments.push({ kind: 'link', label: mdLabel, href: trimmedUrl });
      } else {
        pushText(fullMatch);
      }
    } else if (bareUrl !== undefined) {
      const { url, trailing } = splitTrailingPunctuation(bareUrl);
      if (url && isSafeHref(url)) {
        segments.push({ kind: 'link', label: url, href: url });
        pushText(trailing);
      } else {
        pushText(fullMatch);
      }
    }

    cursor = matchStart + fullMatch.length;
  }

  if (cursor < inputText.length) {
    pushText(inputText.slice(cursor));
  }

  return segments;
}

@Component({
  selector: 'app-inline-linked-text',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `@for (seg of segments(); track $index) {@if (seg.kind === 'link') {<a
        class="inline-text-link"
        [href]="seg.href"
        target="_blank"
        rel="noopener noreferrer"
        (click)="$event.stopPropagation()"
        >{{ seg.label }}</a
      >} @else {{{ seg.text }}}}`,
  styles: [
    `
      :host {
        display: inline;
      }

      .inline-text-link {
        color: inherit;
        text-decoration: underline;
        word-break: break-word;
      }

      .inline-text-link:hover {
        opacity: 0.8;
      }
    `,
  ],
})
export class InlineLinkedTextComponent {
  text = input<string>('');
  protected readonly segments = computed(() => parseInlineLinks(this.text() || ''));
}
