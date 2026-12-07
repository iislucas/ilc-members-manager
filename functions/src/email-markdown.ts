// Single source of truth for the tiny Markdown subset that outbound emails
// support.
//
// Emails are assembled by a very small renderer (markdownToHtml, used by
// sendTemplateEmail) rather than the full editor pipeline, so only a handful of
// constructs turn into HTML. Anything else is passed through as literal text in
// the email. To keep the editing UI honest, the template editor both restricts
// its toolbar to this subset and calls findUnsupportedEmailMarkdown to warn when
// body content strays outside it — and because both the renderer and the warning
// live here, they can't drift apart.

// The supported constructs, for display in the editor UI.
export const SUPPORTED_EMAIL_MARKDOWN = 'bold (**text**), links ([label](url)), and line breaks';

// Replaces `{key}` tokens in a template string with the corresponding value from `replacements`.
export function formatTemplate<T extends object = Record<string, unknown>>(
  template: string,
  replacements?: T,
): string {
  if (!template) return '';
  if (!replacements) return template;
  let result = template;
  for (const [key, value] of Object.entries(replacements)) {
    result = result.replace(new RegExp(`\\{\\s*${key}\\s*\\}`, 'g'), () => String(value ?? ''));
  }
  return result;
}

/**
 * Escapes HTML special characters so untrusted or literal text (including angle-bracket
 * email addresses like `<user@example.com>` and ampersands) is never interpreted as HTML.
 */
export function escapeHtml(text: string): string {
  if (!text) return '';
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validates that a link URL uses an allowed email-safe protocol (`https:`, `http:`, or `mailto:`)
 * and returns its HTML-attribute-escaped form, or `null` if rejected (e.g. `javascript:`, `data:`).
 */
export function sanitizeEmailHref(rawUrl: string): string | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (!/^(https?:\/\/|mailto:)/i.test(trimmed)) return null;
  return escapeHtml(trimmed);
}

/**
 * Unescapes Markdown backslash escapes produced by rich editors (e.g. `\$49.99` -> `$49.99`,
 * `foo\_bar` -> `foo_bar`) for plain-text email bodies.
 */
export function unescapeMarkdownForPlainText(md: string): string {
  if (!md) return '';
  return md.replace(/\\([\\`*_{}[\]()#+\-.!$])/g, '$1');
}

function renderBoldOnly(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        out += `<strong>${escapeHtml(text.slice(i + 2, end))}</strong>`;
        i = end + 2;
        continue;
      }
    }
    const nextBold = text.indexOf('**', i);
    const sliceEnd = nextBold === -1 ? text.length : Math.max(nextBold, i + 1);
    out += escapeHtml(text.slice(i, sliceEnd));
    i = sliceEnd;
  }
  return out;
}

function findMatchingCloseParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (text[i] === '(') {
      depth++;
    } else if (text[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function renderBasicInline(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    // [label](url)
    if (line[i] === '[') {
      const closeBracket = line.indexOf(']', i + 1);
      if (closeBracket > i + 1 && line[closeBracket + 1] === '(') {
        const closeParen = findMatchingCloseParen(line, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const label = line.slice(i + 1, closeBracket);
          const rawUrl = line.slice(closeBracket + 2, closeParen);
          const safeHref = sanitizeEmailHref(rawUrl);
          const renderedLabel = renderBoldOnly(label);
          out += safeHref ? `<a href="${safeHref}">${renderedLabel}</a>` : renderedLabel;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // **bold**
    if (line[i] === '*' && line[i + 1] === '*') {
      const end = line.indexOf('**', i + 2);
      if (end > i + 2) {
        out += `<strong>${escapeHtml(line.slice(i + 2, end))}</strong>`;
        i = end + 2;
        continue;
      }
    }

    out += escapeHtml(line[i]);
    i++;
  }
  return out;
}

// Renders the supported Markdown subset to the HTML used in outbound emails:
// line breaks, **bold**, and [label](url) links. All literal HTML characters are
// escaped and non-http(s)/mailto links are stripped of their anchor tag.
// Every other Markdown construct is left as-is (so it appears literally in the email).
export function markdownToHtml(md: string): string {
  if (!md) return '';
  return md.split(/\r?\n/).map(renderBasicInline).join('<br>');
}

const ESCAPABLE_MD_CHARS = new Set([
  '\\', '`', '*', '_', '{', '}', '[', ']', '(', ')', '#', '+', '-', '.', '!', '$',
]);

function findClosingDelimiter(text: string, delim: string, startIndex: number): number {
  let i = startIndex;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE_MD_CHARS.has(text[i + 1])) {
      i += 2;
      continue;
    }
    if (text.startsWith(delim, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

function renderSupportInline(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    // Backslash escape from Milkdown / Markdown (e.g. \$, \_, \*)
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE_MD_CHARS.has(text[i + 1])) {
      out += escapeHtml(text[i + 1]);
      i += 2;
      continue;
    }

    // Inline code `code`
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        out += `<code style="background:#f3f4f6;padding:1px 4px;border-radius:3px;">${escapeHtml(text.slice(i + 1, end))}</code>`;
        i = end + 1;
        continue;
      }
    }

    // Link [label](url)
    if (text[i] === '[') {
      const closeBracket = findClosingDelimiter(text, ']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = findMatchingCloseParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const rawUrl = unescapeMarkdownForPlainText(text.slice(closeBracket + 2, closeParen));
          const safeHref = sanitizeEmailHref(rawUrl);
          const renderedLabel = renderSupportInline(label);
          out += safeHref ? `<a href="${safeHref}">${renderedLabel}</a>` : renderedLabel;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // ***bold italic***
    if (text.startsWith('***', i) && i + 3 < text.length && !/\s/.test(text[i + 3])) {
      const end = findClosingDelimiter(text, '***', i + 3);
      if (end > i + 3 && !/\s/.test(text[end - 1])) {
        out += `<strong><em>${renderSupportInline(text.slice(i + 3, end))}</em></strong>`;
        i = end + 3;
        continue;
      }
    }

    // **bold**
    if (text.startsWith('**', i) && i + 2 < text.length && !/\s/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, '**', i + 2);
      if (end > i + 2 && !/\s/.test(text[end - 1])) {
        out += `<strong>${renderSupportInline(text.slice(i + 2, end))}</strong>`;
        i = end + 2;
        continue;
      }
    }

    // *italic*
    if (text[i] === '*' && text[i + 1] !== '*' && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const end = findClosingDelimiter(text, '*', i + 1);
      if (end > i + 1 && !/\s/.test(text[end - 1]) && text[end + 1] !== '*') {
        out += `<em>${renderSupportInline(text.slice(i + 1, end))}</em>`;
        i = end + 1;
        continue;
      }
    }

    // _italic_ (word-boundary guarded so snake_case_identifiers stay literal)
    const prevIsWord = i > 0 && /[A-Za-z0-9_]/.test(text[i - 1]);
    if (text[i] === '_' && !prevIsWord && i + 1 < text.length && !/\s/.test(text[i + 1])) {
      const end = findClosingDelimiter(text, '_', i + 1);
      const nextIsWord = end !== -1 && end + 1 < text.length && /[A-Za-z0-9_]/.test(text[end + 1]);
      if (end > i + 1 && !/\s/.test(text[end - 1]) && !nextIsWord) {
        out += `<em>${renderSupportInline(text.slice(i + 1, end))}</em>`;
        i = end + 1;
        continue;
      }
    }

    out += escapeHtml(text[i]);
    i++;
  }
  return out;
}

/**
 * Safe HTML renderer for outbound support reply emails authored in the support
 * Markdown editor. HTML-escapes all literal content first and renders headings,
 * bullet/numbered lists, horizontal rules, bold, italic, inline code, safe links,
 * and paragraphs cleanly without leaking raw Markdown or Milkdown backslash escapes.
 */
export function supportMarkdownToHtml(md: string): string {
  if (!md) return '';
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];
  let paragraphLines: string[] = [];
  let listType: 'ul' | 'ol' | null = null;
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push(`<p style="margin:0 0 10px 0;">${paragraphLines.map(renderSupportInline).join('<br>')}</p>`);
      paragraphLines = [];
    }
  };

  const flushList = () => {
    if (listType && listItems.length > 0) {
      blocks.push(`<${listType} style="margin:8px 0 10px 0;padding-left:20px;">${listItems.join('')}</${listType}>`);
      listType = null;
      listItems = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
      flushParagraph();
      flushList();
      blocks.push('<hr style="border:none;border-top:1px solid #ddd;margin:16px 0;">');
      continue;
    }

    const headingMatch = rawLine.match(/^\s{0,3}(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      flushParagraph();
      flushList();
      const tag = `h${headingMatch[1].length + 1}`;
      blocks.push(`<${tag} style="margin:12px 0 6px 0;">${renderSupportInline(headingMatch[2].trim())}</${tag}>`);
      continue;
    }

    const ulMatch = rawLine.match(/^\s*[-*+]\s+(.+)$/);
    if (ulMatch) {
      flushParagraph();
      if (listType !== 'ul') {
        flushList();
        listType = 'ul';
      }
      listItems.push(`<li>${renderSupportInline(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = rawLine.match(/^\s*\d+\.\s+(.+)$/);
    if (olMatch) {
      flushParagraph();
      if (listType !== 'ol') {
        flushList();
        listType = 'ol';
      }
      listItems.push(`<li>${renderSupportInline(olMatch[1])}</li>`);
      continue;
    }

    flushList();
    paragraphLines.push(rawLine);
  }

  flushParagraph();
  flushList();

  return blocks.join('');
}

// Returns human-readable names of any Markdown constructs in `md` that the email
// renderer does NOT support (and would therefore leak into the email as literal
// text). Returns an empty array when the content is fully within the supported
// subset. Conservative by design: it strips the supported constructs first so
// their characters (e.g. the `*` in `**bold**`) don't cause false positives, and
// favours missing an edge case over crying wolf.
export function findUnsupportedEmailMarkdown(md: string): string[] {
  if (!md) return [];
  const issues = new Set<string>();

  // Images look like links but with a leading `!`; check before stripping links.
  if (/!\[[^\]]*\]\([^)]*\)/.test(md)) issues.add('images');

  // Remove supported inline markup (and images) so their characters don't trip
  // the block/inline checks below.
  const stripped = md
    .replace(/\*\*[^*]+\*\*/g, '') // bold
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, ''); // links and images

  for (const line of stripped.split(/\r?\n/)) {
    if (/^\s{0,3}#{1,6}\s/.test(line)) issues.add('headings');
    else if (/^\s*[-*+]\s+\S/.test(line)) issues.add('bullet lists');
    else if (/^\s*\d+\.\s+\S/.test(line)) issues.add('numbered lists');
    else if (/^\s*>\s/.test(line)) issues.add('block quotes');
  }

  if (/`[^`]*`/.test(stripped) || /```/.test(stripped)) issues.add('code');

  // Italic: `_text_`, or a single-asterisk `*text*` that survived bold removal.
  if (/_[^_\s][^_]*_/.test(stripped) || /(^|[^*])\*[^*\s][^*]*\*(?!\*)/.test(stripped)) {
    issues.add('italic');
  }

  return [...issues];
}
