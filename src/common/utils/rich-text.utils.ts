import { Transform } from 'class-transformer';
import { FilterXSS, safeAttrValue } from 'xss';

/**
 * Rich text comes from the web (Tiptap) and mobile (Quill) editors as HTML and
 * is rendered as HTML, so only what those editors produce is let through.
 * Keep in sync with `src/utils/sanitize-html.ts` in vmito-fe.
 */
const ALLOWED_TAGS: Record<string, string[]> = {
  p: ['style', 'class'],
  br: [],
  hr: [],
  h1: ['style', 'class'],
  h2: ['style', 'class'],
  h3: ['style', 'class'],
  h4: ['style', 'class'],
  h5: ['style', 'class'],
  h6: ['style', 'class'],
  strong: [],
  b: [],
  em: [],
  i: [],
  u: [],
  s: [],
  del: [],
  sub: [],
  sup: [],
  span: ['style', 'class'],
  div: ['style', 'class'],
  blockquote: ['class'],
  pre: ['class'],
  code: ['class'],
  ul: ['class'],
  ol: ['class', 'start', 'type'],
  li: ['class'],
  a: ['href', 'target', 'rel', 'title'],
  img: ['src', 'alt', 'title', 'width', 'height'],
  table: ['style'],
  colgroup: [],
  col: ['style', 'span'],
  thead: [],
  tbody: [],
  tr: [],
  th: ['style', 'colspan', 'rowspan', 'colwidth'],
  td: ['style', 'colspan', 'rowspan', 'colwidth'],
};

const ALLOWED_STYLES = [
  'text-align',
  'width',
  'min-width',
  'color',
  'background-color',
  'font-weight',
  'font-style',
  'text-decoration',
];

// Editor classes only: any other class could borrow the site's own utility
// classes, e.g. to lay a fake login form over the page.
const EDITOR_CLASS = /^(?:language|ql)-[\w-]+$/;

const richTextFilter = new FilterXSS({
  whiteList: ALLOWED_TAGS,
  stripIgnoreTag: true,
  stripIgnoreTagBody: ['script', 'style'],
  css: {
    whiteList: Object.fromEntries(ALLOWED_STYLES.map((name) => [name, true])),
  },
  safeAttrValue: (tag, name, value, cssFilter) =>
    name === 'class'
      ? value
          .split(/\s+/)
          .filter((className) => EDITOR_CLASS.test(className))
          .join(' ')
      : safeAttrValue(tag, name, value, cssFilter),
});

/** Plain text (no `<`) can't inject anything and is returned untouched. */
export const sanitizeRichText = (html: string): string =>
  html.includes('<') ? richTextFilter.process(html) : html;

/** DTO decorator: cleans an HTML string field before it is validated. */
export const SanitizeRichText = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? sanitizeRichText(value) : value
  );
