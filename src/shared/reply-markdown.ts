import { Marked, Renderer, Tokenizer } from 'marked';

const markdown = new Marked({ gfm: true, breaks: true });
const windowsPath = /^(?:[a-z]:[\\/]|\\\\)/i;

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function preserveWindowsPath(raw: string, href: string, hasTitle: boolean) {
  const target = raw.trim();
  const destination = target.startsWith('<') && target.includes('>') ? target.slice(1, target.indexOf('>'))
    : hasTitle ? target.split(/\s+/)[0] : target;
  // CommonMark consumes the backslash in paths such as workspace\.modelroute-workbench-artifacts.
  const relativeWindowsPath = !/^[a-z][a-z\d+.-]*:/i.test(destination) && /\\[\p{L}\p{N}._-]/u.test(destination);
  return windowsPath.test(destination) || relativeWindowsPath ? destination : href;
}

function inlineDestination(raw: string, href: string, hasTitle: boolean) {
  const delimiter = raw.indexOf('](');
  return delimiter === -1 ? href : preserveWindowsPath(raw.slice(delimiter + 2, -1), href, hasTitle);
}

function destinationUrl(href: string, sessionId: string, image = false): string | undefined {
  const value = href.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return;
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (!url.username && !url.password && (!image || url.protocol === 'https:')) return url.href;
    } catch { return; }
    return;
  }
  if (value.startsWith('//') || (!windowsPath.test(value) && /^[a-z][a-z\d+.-]*:/i.test(value) && !/^file:\/\/\//i.test(value))) return;
  return '/api/sessions/' + encodeURIComponent(sessionId) + '/files?path=' + encodeURIComponent(value) + '&preview=1';
}

export function renderReply(text: string, sessionId: string): string {
  const renderer = new Renderer();
  const tokenizer = new Tokenizer();
  const parseDefinition = tokenizer.def.bind(tokenizer);
  tokenizer.def = source => {
    const definition = parseDefinition(source);
    if (definition) {
      const delimiter = definition.raw.indexOf(']:');
      if (delimiter !== -1) {
        definition.href = preserveWindowsPath(definition.raw.slice(delimiter + 2), definition.href, Boolean(definition.title));
      }
    }
    return definition;
  };
  renderer.html = ({ text }) => escapeHtml(text);
  renderer.link = function (token) {
    const label = this.parser.parseInline(token.tokens);
    const href = destinationUrl(inlineDestination(token.raw, token.href, Boolean(token.title)), sessionId);
    return href ? link(href, label) : label;
  };
  renderer.image = (token) => {
    const src = destinationUrl(inlineDestination(token.raw, token.href, Boolean(token.title)), sessionId, true);
    const alt = escapeHtml(token.text);
    if (!src) return alt;
    const image = '<img src="' + escapeHtml(src) + '" alt="' + alt + '" loading="lazy" decoding="async" referrerpolicy="no-referrer">';
    return link(src, image);
  };
  return markdown.parse(text, { async: false, renderer, tokenizer });
}

function link(href: string, content: string) {
  return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener noreferrer">' + content + '</a>';
}
