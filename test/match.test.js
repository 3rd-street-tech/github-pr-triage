// Which pages the userscript manager injects the script into.
//
// A userscript manager evaluates @match only when a document loads.
// GitHub moves between most of its pages with client-side (Turbo)
// navigation, which loads no new document, so a PR page reached from
// an unmatched page (the repo's own PR list, the repo home,
// notifications) never gets the script until a reload. The script must
// therefore be present on every GitHub page from which a PR page can be
// reached, and decide at run time which page type it is on.
const { readScript } = require('./extract-functions');

function readMatchPatterns(src) {
  const header = src.slice(src.indexOf('// ==UserScript=='), src.indexOf('// ==/UserScript=='));
  return [...header.matchAll(/^\/\/ @match\s+(\S+)\s*$/gm)].map((m) => m[1]);
}

// Chrome-style match pattern: scheme://host/path, '*' in the path
// matches any run of characters (including '/').
function matchPatternToRegExp(pattern) {
  const m = pattern.match(/^(https?):\/\/([^/]+)(\/.*)$/);
  if (!m) throw new Error(`unsupported @match pattern: ${pattern}`);
  const [, scheme, host, path] = m;
  const escape = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const pathRe = path.split('*').map(escape).join('.*');
  return new RegExp(`^${scheme}://${escape(host)}${pathRe}$`);
}

function isInjected(url, patterns) {
  return patterns.some((p) => matchPatternToRegExp(p).test(url));
}

describe('@match coverage', () => {
  const patterns = readMatchPatterns(readScript());

  it('reads at least one @match pattern from the header', () => {
    expect(patterns.length).toBeGreaterThan(0);
  });

  it.each([
    'https://github.com/octo/repo/pull/12',
    'https://github.com/octo/repo/pull/12/files',
    'https://github.com/pulls',
    'https://github.com/pulls/review-requested'
  ])('injects on a page the script renders: %s', (url) => {
    expect(isInjected(url, patterns)).toBe(true);
  });

  it.each([
    'https://github.com/octo/repo/pulls',
    'https://github.com/octo/repo/pulls?q=is%3Aopen',
    'https://github.com/octo/repo',
    'https://github.com/octo/repo/issues/7',
    'https://github.com/notifications',
    'https://github.com/'
  ])('injects on a page a PR can be soft-navigated to from: %s', (url) => {
    expect(isInjected(url, patterns)).toBe(true);
  });

  it('does not inject outside github.com', () => {
    expect(isInjected('https://gist.github.com/octo/abc', patterns)).toBe(false);
    expect(isInjected('https://example.com/octo/repo/pull/12', patterns)).toBe(false);
  });
});
