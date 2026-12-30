// Commit-SHA and head-SHA extraction from a PR's commits page.
// Ported from the project's original node harness; assertions unchanged.
const { loadFunctions, readFixture } = require('./extract-functions');

const { extractCommitShas, extractHeadSha } = loadFunctions(['extractCommitShas', 'extractHeadSha']);
const html = readFixture('react-pr33993-commits.html');

describe('extractCommitShas / extractHeadSha', () => {
  const shas = extractCommitShas(html);

  it('extracts the commit list in API order', () => {
    expect(shas).toEqual([
      '294fa2c42234fbbabf2afadae50914e3abf9574d',
      '6cd727ccbdeb604fc0e29e1c9b8775fc197483a4',
      '3510ee0b72906a205956ae84cb5ced2bcc6157d3'
    ]);
  });

  it('headSha comes from the page payload', () => {
    expect(extractHeadSha(html, shas)).toBe('3510ee0b72906a205956ae84cb5ced2bcc6157d3');
  });

  it('headSha falls back to the last commit when no payload is present', () => {
    expect(extractHeadSha('<html></html>', shas)).toBe('3510ee0b72906a205956ae84cb5ced2bcc6157d3');
  });

  it('empty html yields no SHAs and no head', () => {
    expect(extractCommitShas('<html></html>')).toEqual([]);
    expect(extractHeadSha('<html></html>', [])).toBeNull();
  });
});
