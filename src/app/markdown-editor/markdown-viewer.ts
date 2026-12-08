import { Component, input, effect, signal, inject, ChangeDetectionStrategy } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import DOMPurify from 'dompurify';
import { compileMarkdownToHtml } from './markdown-config';

const MAX_MARKDOWN_CACHE_ENTRIES = 500;
const sanitizedMarkdownCache = new Map<string, string>();

function getSanitizedHtml(markdown: string): string {
  if (!markdown) return '';
  const cached = sanitizedMarkdownCache.get(markdown);
  if (cached !== undefined) {
    // Refresh LRU order
    sanitizedMarkdownCache.delete(markdown);
    sanitizedMarkdownCache.set(markdown, cached);
    return cached;
  }
  const rawHtml = compileMarkdownToHtml(markdown);
  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    ADD_TAGS: ['figure', 'figcaption'],
    ADD_ATTR: ['data-bullet', 'target', 'class'],
  });
  if (sanitizedMarkdownCache.size >= MAX_MARKDOWN_CACHE_ENTRIES) {
    const oldestKey = sanitizedMarkdownCache.keys().next().value;
    if (oldestKey !== undefined) sanitizedMarkdownCache.delete(oldestKey);
  }
  sanitizedMarkdownCache.set(markdown, cleanHtml);
  return cleanHtml;
}

@Component({
  selector: 'app-markdown-viewer',
  imports: [],
  template: `<div class="markdown-viewer" [innerHTML]="safeHtml()"></div>`,
  styleUrl: './markdown-viewer.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarkdownViewer {
  markdown = input<string>('');
  safeHtml = signal<SafeHtml>('');
  private sanitizer = inject(DomSanitizer);

  constructor() {
    effect(() => {
      const val = this.markdown();
      this.safeHtml.set(this.sanitizer.bypassSecurityTrustHtml(getSanitizedHtml(val)));
    });
  }
}
