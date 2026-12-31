import { Marked } from 'marked';

/**
 * AI/candidate-supplied markdown is untrusted: a resume or model reply can
 * carry raw HTML (`<img onerror=...>`) or `javascript:` links, and marked
 * deliberately does not sanitize its output. Render with raw HTML escaped
 * and only allowlisted link/image schemes, so the result is safe for
 * dangerouslySetInnerHTML without a sanitizer dependency. Markdown
 * formatting (headings, lists, tables, code, emphasis) is preserved;
 * embedded raw HTML shows as visible text instead of executing.
 */

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Browsers ignore ASCII whitespace/control chars inside a scheme and decode
// character references in attributes, so normalize both before checking.
const normalizeForSchemeCheck = (href: string): string =>
  href
    .replace(/&#x([0-9a-fA-F]+);?/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_m, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/[\u0000-\u0020\u007f]/g, '');

const isSafeHref = (href: string, allowMailto: boolean): boolean => {
  const normalized = normalizeForSchemeCheck(href);
  if (!normalized) return false;
  if (/^(?:https?:\/\/)/i.test(normalized)) return true;
  if (allowMailto && /^mailto:[^@\s]+@[^@\s]+$/i.test(normalized)) return true;
  // Relative references only: fragment, root/relative path, query.
  // Protocol-relative (//host) is excluded: it inherits the page scheme
  // and can point anywhere.
  return /^(?:#|\/(?![/\\])|\.\/|\.\.\/|\?)/.test(normalized);
};

/** Absolute http(s) URL with no embedded credentials, or null. */
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(normalizeForSchemeCheck(value));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

const marked = new Marked({
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (!isSafeHref(href, true)) return label;
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      const external = /^https?:\/\//i.test(normalizeForSchemeCheck(href));
      const rel = external ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a href="${escapeHtml(href)}"${titleAttr}${rel}>${label}</a>`;
    },
    image({ href, title, text }) {
      if (!isSafeHref(href, false) || !/^https?:\/\//i.test(normalizeForSchemeCheck(href))) {
        return escapeHtml(text);
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr} loading="lazy" />`;
    },
  },
});

export function renderSafeMarkdown(markdown: unknown): string {
  if (typeof markdown !== 'string' || !markdown) return '';
  return marked.parse(markdown, { async: false }) as string;
}
