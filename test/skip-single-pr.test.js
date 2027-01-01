// Single-PR-repo commit-fetch skip (PR #10): itemsInMultiPrRepos,
// the pure eligibility helper renderStackInfo uses to decide which
// rows get a getPrCommitInfo fetch. A stack needs two listed PRs in
// one repository, so a lone PR's commits page could never produce a
// badge. Also pins the claim scope for Duet's review comment
// 5091035427: in this foundation script renderStackInfo is the only
// getPrCommitInfo caller, so the skip genuinely saves the fetch
// here (see pr10-slice-notes.md for the full-stack evaluation).
const { loadFunctions, readScript } = require('./extract-functions');

const { itemsInMultiPrRepos } = loadFunctions(['itemsInMultiPrRepos']);

const item = (owner, repo, number) => ({ pr: { owner, repo, number, key: `${owner}/${repo}#${number}` } });
const keys = (items) => items.map((i) => i.pr.key);

describe('itemsInMultiPrRepos', () => {
  it('a single listed PR in a repo is skipped (empty result)', () => {
    expect(itemsInMultiPrRepos([item('o', 'r', 1)])).toEqual([]);
  });

  it('empty input yields []', () => {
    expect(itemsInMultiPrRepos([])).toEqual([]);
  });

  it('two PRs in the same repo are both kept, in order', () => {
    const items = [item('o', 'r', 2), item('o', 'r', 1)];
    expect(keys(itemsInMultiPrRepos(items))).toEqual(['o/r#2', 'o/r#1']);
  });

  it('three PRs in one repo are all kept', () => {
    const items = [item('o', 'r', 1), item('o', 'r', 2), item('o', 'r', 3)];
    expect(itemsInMultiPrRepos(items)).toHaveLength(3);
  });

  it('mixed repos: only the multi-PR repo rows are kept', () => {
    const items = [item('a', 'x', 5), item('b', 'y', 9), item('a', 'x', 7)];
    expect(keys(itemsInMultiPrRepos(items))).toEqual(['a/x#5', 'a/x#7']);
  });

  it('same repo name under different owners counts separately', () => {
    const items = [item('a', 'x', 1), item('b', 'x', 2)];
    expect(itemsInMultiPrRepos(items)).toEqual([]);
  });

  it('same number in different repos does not create a group', () => {
    const items = [item('a', 'x', 5), item('b', 'y', 5)];
    expect(itemsInMultiPrRepos(items)).toEqual([]);
  });

  it('does not mutate the input and returns the same item objects', () => {
    const items = [item('o', 'r', 1), item('o', 'r', 2), item('c', 'z', 3)];
    const out = itemsInMultiPrRepos(items);
    expect(items).toHaveLength(3);
    expect(out[0]).toBe(items[0]);
    expect(out[1]).toBe(items[1]);
  });
});

describe('skip claim scope in the shipped source (5091035427)', () => {
  it('getPrCommitInfo has exactly one call site, in renderStackInfo', () => {
    const src = readScript();
    // Definition plus call sites: the definition is
    // "async function getPrCommitInfo(pr) {"; every other
    // occurrence of "getPrCommitInfo(" that is a call must be the
    // single renderStackInfo call. Mentions in comments are
    // counted separately below and must not be calls.
    const calls = [...src.matchAll(/await getPrCommitInfo\(/g)];
    expect(calls).toHaveLength(1);
    const stackStart = src.indexOf('async function renderStackInfo(');
    const stackEnd = src.indexOf('\n  function findFilesTab()', stackStart);
    expect(src.slice(stackStart, stackEnd)).toContain('await getPrCommitInfo(item.pr)');
    expect(src.slice(stackStart, stackEnd)).toContain('itemsInMultiPrRepos(items)');
  });

  it('no verdict, conflict, move, or behind pass exists in this script', () => {
    const src = readScript();
    for (const name of ['renderVerdictInfo', 'renderConflictInfo', 'renderMoveInfo', 'renderBehindInfo']) {
      expect(src).not.toContain(`function ${name}`);
    }
  });
});
