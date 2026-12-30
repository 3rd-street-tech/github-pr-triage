// extractLineSummariesFromHtml / findCompareFileListUrl: diff-summary
// extraction for own counts. Ported from the original node harness;
// assertions unchanged, including the .diff ground truth for the
// captured compare fragment (7 files, 181 additions, 7 deletions —
// each file's summary counted exactly once).
const { loadFunctions, readFixture } = require('./extract-functions');

const { extractLineSummariesFromHtml, findCompareFileListUrl } = loadFunctions(
  ['extractLineSummariesFromHtml', 'findCompareFileListUrl']
);

describe('extractLineSummariesFromHtml', () => {
  it('compare fragment sums to .diff ground truth', () => {
    const fragment = readFixture('react-compare-filelist.html');
    expect(extractLineSummariesFromHtml(fragment)).toEqual(
      { changedFiles: 7, additions: 181, deletions: 7, changedLines: 188 });
  });

  it('files page partial sums', () => {
    // Unauthenticated capture: GitHub served only 10 of 23 file diffs
    // in the initial HTML, summing 187/22.
    const files = readFixture('react-pr33993-files.html');
    expect(extractLineSummariesFromHtml(files)).toEqual(
      { changedFiles: 10, additions: 187, deletions: 22, changedLines: 209 });
  });

  it('commits page has no summaries', () => {
    const commitsHtml = readFixture('react-pr33993-commits.html');
    expect(extractLineSummariesFromHtml(commitsHtml)).toBeNull();
  });

  it('Lines changed phrasing', () => {
    expect(extractLineSummariesFromHtml(
      '<span>Lines changed: 1,234 additions &amp; 56 deletions</span>')).toEqual(
      { changedFiles: 1, additions: 1234, deletions: 56, changedLines: 1290 });
  });

  it('singular per-file phrasing', () => {
    expect(extractLineSummariesFromHtml(
      '<span class="sr-only"> 1 change: 1 addition &amp; 1 deletion </span>')).toEqual(
      { changedFiles: 1, additions: 1, deletions: 1, changedLines: 2 });
  });

  it('no summaries', () => {
    expect(extractLineSummariesFromHtml('<html><body>nothing</body></html>')).toBeNull();
  });
});

describe('findCompareFileListUrl', () => {
  it('fragment URL found in compare page', () => {
    const pageHtml = readFixture('react-compare-page.html');
    const url = findCompareFileListUrl(pageHtml, { owner: 'react', repo: 'react' }, 'aaa...bbb');
    expect(url).toContain('/compare/file-list?range=294fa2c');
  });

  it('fragment URL fallback construction', () => {
    expect(findCompareFileListUrl('<html></html>', { owner: 'o', repo: 'r' }, 'aaa...bbb'))
      .toBe('/o/r/compare/file-list?range=aaa...bbb');
  });
});
