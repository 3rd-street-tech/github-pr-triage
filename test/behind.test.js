// Behind-main badge: base extraction from the commits-page payload
// and commit counting from a compare page. The pure extractors are
// ported from PR #8's original slice; getBehindCount itself is
// exercised only through these extractors here (it needs the
// session fetch and cache, which the harness does not stub).
const { loadFunctions, readFixture } = require('./extract-functions');

const { extractBaseSha, extractBaseBranch, extractCompareCommitCount } = loadFunctions([
  'extractBaseSha',
  'extractBaseBranch',
  'extractCompareCommitCount'
]);

const commitsHtml = readFixture('react-pr33993-commits.html');
const compareHtml = readFixture('react-compare-page.html');

describe('extractBaseSha / extractBaseBranch', () => {
  it('reads baseSha from the commits page payload', () => {
    expect(extractBaseSha(commitsHtml)).toBe('129aa85e1621f31d382d3b8bf7a5aa456daf3d59');
  });

  it('reads baseBranch from the commits page payload', () => {
    expect(extractBaseBranch(commitsHtml)).toBe('main');
  });

  it('reads baseBranch from an escaped payload without a trailing backslash', () => {
    expect(extractBaseBranch('{\\"baseBranch\\":\\"main\\"}')).toBe('main');
  });

  it('returns null when the payload carries neither field', () => {
    expect(extractBaseSha('<html></html>')).toBeNull();
    expect(extractBaseBranch('<html></html>')).toBeNull();
    expect(extractBaseSha(null)).toBeNull();
    expect(extractBaseBranch(null)).toBeNull();
  });
});

describe('extractCompareCommitCount', () => {
  it('counts the distinct commits linked from the compare fixture', () => {
    // The captured compare range is 294fa2c...3510ee0, whose REST
    // ahead_by is 2.
    expect(extractCompareCommitCount(compareHtml)).toBe(2);
  });

  it('de-duplicates repeated links and ignores PR commit links', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const c = 'c'.repeat(40);
    const html =
      `<a href="/o/r/commit/${a}">x</a>` +
      `<a href="/o/r/commit/${a}">same commit again</a>` +
      `<a href="/o/r/pull/3/commits/${b}">a PR commit link, not a repo commit link</a>` +
      `<a href="/o/r/commit/${c}">y</a>`;
    expect(extractCompareCommitCount(html)).toBe(2);
  });

  it('yields 0 for a compare with no commits and for empty input', () => {
    expect(extractCompareCommitCount('<html></html>')).toBe(0);
    expect(extractCompareCommitCount(null)).toBe(0);
  });
});
