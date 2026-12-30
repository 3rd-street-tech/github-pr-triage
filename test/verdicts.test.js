// Review-verdict extraction and summarization for the verdict badge,
// plus getPrVerdict's cache/TTL/in-flight behavior. Ported from the
// original node harness; assertions unchanged, including the REST API
// ground truth for the captured vscode review fixture.
const { loadFunctions, extractFunction, readScript, readFixture } = require('./extract-functions');

const { extractReviews, summarizeVerdicts } = loadFunctions(
  ['indexReviewAnchors', 'parseReviewHeader', 'extractReviewCommit', 'extractReviews', 'summarizeVerdicts']
);

const HEAD = '92425b9160a60ef2e8b5dca749cb01d3669b8404';
const OLD = 'f4f5130becf81098ac2223dbe7e599d20adbf05b';

// Blocks are built the way GitHub's timeline builds them: an anchored
// container, a header naming the reviewer and verdict, a
// "View reviewed changes" link, then the review body.
const block = (id, header, body, sha) => `
<div id="pullrequestreview-${id}">
  <a href="/${header.split(' ')[0]}">${header.split(' ')[0]}</a> ${header.slice(header.indexOf(' ') + 1)}
  ${sha ? `<a href="/o/r/pull/9/files/${sha}">View reviewed changes</a>` : ''}
  <div class="body">${body || ''}</div>
</div>`;

describe('extractReviews: real fixture (microsoft/vscode#300000)', () => {
  // REST API ground truth: review 3910041141, roblourens, APPROVED,
  // commit_id 92425b9160...; review 3909527068, Copilot bot,
  // COMMENTED, commit_id f4f5130b....
  const extracted = extractReviews(readFixture('vscode-pr300000-reviews.html'));
  const approvals = extracted.filter((r) => r.state === 'APPROVED');

  it('exactly one approval extracted', () => {
    expect(approvals.length).toBe(1);
  });

  it('approval matches API ground truth', () => {
    expect(approvals[0] && {
      reviewId: approvals[0].reviewId,
      reviewer: approvals[0].reviewer,
      commitSha: approvals[0].commitSha
    }).toEqual({ reviewId: '3910041141', reviewer: 'roblourens', commitSha: HEAD });
  });

  it('no changes-requested invented', () => {
    expect(extracted.filter((r) => r.state === 'CHANGES_REQUESTED').length).toBe(0);
  });

  it('copilot block yields no verdict entry', () => {
    expect(extracted.filter((r) => r.reviewId === '3909527068' && r.state !== 'COMMENTED').length).toBe(0);
  });

  it('summary at the verdict commit is a current approval', () => {
    expect(summarizeVerdicts(extracted, HEAD)).toEqual(
      { state: 'APPROVED', current: true, perReviewer: [{ reviewer: 'roblourens', state: 'APPROVED', commitSha: HEAD, current: true }] });
  });

  it('summary at a moved head is a stale approval', () => {
    expect(summarizeVerdicts(extracted, OLD)).toEqual(
      { state: 'APPROVED', current: false, perReviewer: [{ reviewer: 'roblourens', state: 'APPROVED', commitSha: HEAD, current: false }] });
  });
});

describe('extractReviews: synthetic HTML', () => {
  it('quoted approval does not invert a changes-requested header', () => {
    expect(extractReviews(block('1', 'alice requested changes', 'Note: bob approved these changes yesterday, but the blocker stands.', HEAD)))
      .toEqual([{ reviewId: '1', reviewer: 'alice', state: 'CHANGES_REQUESTED', commitSha: HEAD }]);
  });

  it('quoted changes-requested does not invent a verdict', () => {
    expect(extractReviews(block('2', 'carol commented', 'dave requested changes on the last round; I disagree.', HEAD)))
      .toEqual([{ reviewId: '2', reviewer: 'carol', state: 'COMMENTED', commitSha: HEAD }]);
  });

  it('verdict-less block invents nothing', () => {
    expect(extractReviews(
      block('3', 'somebot reviewed', '', null) + block('4', 'eve approved these changes', '', HEAD)))
      .toEqual([{ reviewId: '4', reviewer: 'eve', state: 'APPROVED', commitSha: HEAD }]);
  });

  it('reviewed-changes link beats an earlier quoted link', () => {
    expect(extractReviews(
      `<div id="pullrequestreview-5"><a href="/frank">frank</a> approved these changes
       <a href="/o/r/pull/9/files/${OLD}">quoted file</a>
       <a href="/o/r/pull/9/files/${HEAD}">View reviewed changes</a></div>`))
      .toEqual([{ reviewId: '5', reviewer: 'frank', state: 'APPROVED', commitSha: HEAD }]);
  });

  it('commits link fallback', () => {
    expect(extractReviews(`<div id="pullrequestreview-6"><a href="/gina">gina</a> approved these changes
     <a href="/o/r/pull/9/commits/${HEAD}">View reviewed changes</a></div>`))
      .toEqual([{ reviewId: '6', reviewer: 'gina', state: 'APPROVED', commitSha: HEAD }]);
  });

  it('label-less verdict block yields nothing', () => {
    expect(extractReviews(`<div id="pullrequestreview-14"><a href="/judy">judy</a> approved these changes
     <div>Looks good to me.</div></div>`))
      .toEqual([]);
  });

  it('bot reviewer normalized', () => {
    expect(extractReviews(block('7', 'copilot-pull-request-reviewer[bot] approved these changes', '', HEAD)))
      .toEqual([{ reviewId: '7', reviewer: 'copilot-pull-request-reviewer', state: 'APPROVED', commitSha: HEAD }]);
  });

  it('dismissal entry follows the review', () => {
    const withDismissal = extractReviews(
      block('8', 'duet approved these changes', '', HEAD) +
      '<div id="event-555">bryant dismissed duet\u2019s stale review</div>');
    expect(withDismissal).toEqual([
      { reviewId: '8', reviewer: 'duet', state: 'APPROVED', commitSha: HEAD },
      { reviewId: null, reviewer: 'duet', state: 'DISMISSED', commitSha: null }
    ]);
    expect(summarizeVerdicts(withDismissal, HEAD)).toBeNull();
  });

  it('earlier dismissal does not clear a later review', () => {
    expect(summarizeVerdicts(extractReviews(
      '<div id="event-556">bryant dismissed duet\u2019s stale review</div>' +
      block('9', 'duet approved these changes', '', HEAD)), HEAD).state).toBe('APPROVED');
  });

  it('quoted dismissal in a review body invents nothing', () => {
    expect(extractReviews(
      block('10', 'echo approved these changes', 'For the record: I dismissed duet\u2019s stale review on the other PR.', HEAD)))
      .toEqual([{ reviewId: '10', reviewer: 'echo', state: 'APPROVED', commitSha: HEAD }]);
  });

  it('verdict-less block with quoted verdict in body invents nothing', () => {
    expect(extractReviews(
      `<div id="pullrequestreview-11"><a href="/somebot">somebot</a> reviewed
       <a href="/o/r/pull/9/files/${OLD}">View reviewed changes</a>
       <div>As noted, alice approved these changes on the parent PR.</div></div>`))
      .toEqual([]);
  });

  it('following comment cannot supply a verdict', () => {
    expect(extractReviews(
      '<div id="pullrequestreview-400"><a href="/somebot">somebot</a> reviewed</div>' +
      '<div id="issuecomment-9001"><a href="/alice">alice</a> approved these changes earlier \u2014 see View reviewed changes</div>'))
      .toEqual([]);
  });

  it('following event cannot supply a verdict', () => {
    expect(extractReviews(
      '<div id="pullrequestreview-401"><a href="/somebot">somebot</a> reviewed</div>' +
      '<div id="event-9002"><a href="/alice">alice</a> approved these changes \u2014 View reviewed changes</div>'))
      .toEqual([]);
  });

  it('deep body quotes invent nothing', () => {
    expect(extractReviews(
      `<div id="pullrequestreview-15"><a href="/somebot">somebot</a> reviewed
       <div>${'padding prose '.repeat(60)}alice approved these changes, and I clicked view reviewed changes to check.</div></div>`))
      .toEqual([]);
  });

  it('dismissal quoted in an unknown-id block invents nothing', () => {
    expect(summarizeVerdicts(extractReviews(
      block('16', 'duet approved these changes', '', HEAD) +
      '<div id="event-777">someone pushed</div>' +
      `<article id="issue-4039338463">bryant dismissed duet\u2019s stale review</article>`), HEAD).state)
      .toBe('APPROVED');
  });

  it('link-less block does not steal the next block\u2019s commit', () => {
    expect(extractReviews(
      `<div id="pullrequestreview-12"><a href="/hank">hank</a> approved these changes <span>View reviewed changes</span></div>` +
      block('13', 'ivan approved these changes', '', HEAD)))
      .toEqual([
        { reviewId: '12', reviewer: 'hank', state: 'APPROVED', commitSha: null },
        { reviewId: '13', reviewer: 'ivan', state: 'APPROVED', commitSha: HEAD }
      ]);
  });
});

describe('summarizeVerdicts: synthetic review lists', () => {
  const R = (reviewer, state, commitSha) => ({ reviewId: '0', reviewer, state, commitSha });

  it('single current approval', () => {
    expect(summarizeVerdicts([R('duet', 'APPROVED', HEAD)], HEAD)).toEqual(
      { state: 'APPROVED', current: true, perReviewer: [{ reviewer: 'duet', state: 'APPROVED', commitSha: HEAD, current: true }] });
  });

  it('single stale approval', () => {
    expect(summarizeVerdicts([R('duet', 'APPROVED', OLD)], HEAD)).toEqual(
      { state: 'APPROVED', current: false, perReviewer: [{ reviewer: 'duet', state: 'APPROVED', commitSha: OLD, current: false }] });
  });

  it('changes requested dominates', () => {
    expect(summarizeVerdicts(
      [R('duet', 'APPROVED', HEAD), R('echo', 'CHANGES_REQUESTED', HEAD)], HEAD).state)
      .toBe('CHANGES_REQUESTED');
  });

  it('mixed reviewers, stale CR decides', () => {
    expect(summarizeVerdicts(
      [R('duet', 'APPROVED', HEAD), R('echo', 'CHANGES_REQUESTED', OLD)], HEAD)).toEqual(
      { state: 'CHANGES_REQUESTED', current: false, perReviewer: [
        { reviewer: 'duet', state: 'APPROVED', commitSha: HEAD, current: true },
        { reviewer: 'echo', state: 'CHANGES_REQUESTED', commitSha: OLD, current: false }
      ] });
  });

  it('one current CR makes summary current', () => {
    expect(summarizeVerdicts(
      [R('echo', 'CHANGES_REQUESTED', OLD), R('duet', 'CHANGES_REQUESTED', HEAD)], HEAD).current)
      .toBe(true);
  });

  it('later verdict supersedes', () => {
    expect(summarizeVerdicts(
      [R('duet', 'CHANGES_REQUESTED', OLD), R('duet', 'APPROVED', HEAD)], HEAD)).toEqual(
      { state: 'APPROVED', current: true, perReviewer: [{ reviewer: 'duet', state: 'APPROVED', commitSha: HEAD, current: true }] });
  });

  it('dismissal clears standing verdict', () => {
    expect(summarizeVerdicts(
      [R('duet', 'APPROVED', HEAD), R('duet', 'DISMISSED', HEAD)], HEAD)).toBeNull();
  });

  it('dismissal is per-reviewer', () => {
    expect(summarizeVerdicts(
      [R('duet', 'APPROVED', HEAD), R('echo', 'APPROVED', HEAD), R('duet', 'DISMISSED', HEAD)], HEAD)).toEqual(
      { state: 'APPROVED', current: true, perReviewer: [{ reviewer: 'echo', state: 'APPROVED', commitSha: HEAD, current: true }] });
  });

  it('comments do not decide', () => {
    expect(summarizeVerdicts(
      [R('duet', 'COMMENTED', HEAD), R('echo', 'COMMENTED', HEAD)], HEAD)).toBeNull();
  });

  it('no reviews', () => {
    expect(summarizeVerdicts([], HEAD)).toBeNull();
  });

  it('null reviews', () => {
    expect(summarizeVerdicts(null, HEAD)).toBeNull();
  });

  it('unknown commit is not current', () => {
    expect(summarizeVerdicts([R('duet', 'APPROVED', null)], HEAD)).toEqual(
      { state: 'APPROVED', current: false, perReviewer: [{ reviewer: 'duet', state: 'APPROVED', commitSha: null, current: false }] });
  });
});

describe('getPrVerdict: cache / TTL / in-flight sharing', () => {
  it('caches within the TTL, shares in-flight fetches, retries after failure', async () => {
    // Custom sandbox: getPrVerdict depends on the script's CACHE,
    // throttle constant, and session fetcher, which the plain loader
    // cannot supply.
    const srcAll = readScript();
    const decls = srcAll.match(/const VERDICT_FETCHED_AT = new Map\(\);[\s\S]*?const VERDICT_IN_FLIGHT = new Set\(\);/)[0];
    const names = ['indexReviewAnchors', 'parseReviewHeader', 'extractReviewCommit', 'extractReviews', 'summarizeVerdicts', 'getPrVerdict'];
    const code = names.map((n) => extractFunction(srcAll, n)).join('\n');
    globalThis.__fetch = { count: 0, impl: async () => '' };
    const factory = new Function(`
      const CACHE = new Map();
      const MIN_RUN_INTERVAL_MS = 60000;
      const log = () => {};
      const sessionFetchText = async () => { __fetch.count++; return __fetch.impl(); };
      ${decls}
      ${code}
      return { getPrVerdict };
    `);
    const { getPrVerdict } = factory.call({});
    const pr = { key: 'o/r#9', basePath: '/o/r/pull/9' };
    const pageWithApproval = block('21', 'duet approved these changes', '', HEAD);

    __fetch.impl = async () => pageWithApproval;
    const first = await getPrVerdict(pr, HEAD);
    expect(first && first.state).toBe('APPROVED');
    expect(__fetch.count).toBe(1);

    const second = await getPrVerdict(pr, HEAD);
    expect(__fetch.count).toBe(1);
    expect(second && second.state).toBe('APPROVED');

    // Concurrent callers during a slow first fetch share it.
    __fetch.impl = async () => { await new Promise((r) => setTimeout(r, 30)); return pageWithApproval; };
    const realNow = Date.now;
    Date.now = () => realNow() + 61000; // expire the TTL
    const [c1, c2] = await Promise.all([getPrVerdict(pr, HEAD), getPrVerdict(pr, HEAD)]);
    expect(__fetch.count).toBe(2);
    expect(c1 === c2).toBe(true);
    Date.now = realNow;

    // A failed fetch is not cached: the next call retries.
    __fetch.impl = async () => { throw new Error('boom'); };
    Date.now = () => realNow() + 122000;
    let threw = false;
    try { await getPrVerdict(pr, HEAD); } catch { threw = true; }
    expect(threw).toBe(true);
    __fetch.impl = async () => pageWithApproval;
    const afterFail = await getPrVerdict(pr, HEAD);
    expect(afterFail && afterFail.state).toBe('APPROVED');
    Date.now = realNow;
  });
});

describe('getPrCommitInfo: #commits cache TTL (PR #3 blocking fix)', () => {
  it('re-fetches after the TTL so the head refreshes; shares in-flight; retries after failure', async () => {
    const srcAll = readScript();
    const decls = srcAll.match(/const COMMIT_INFO_FETCHED_AT = new Map\(\);[\s\S]*?const COMMIT_INFO_IN_FLIGHT = new Set\(\);/)[0];
    const names = ['extractCommitShas', 'extractHeadSha', 'truncateAtHead', 'getPrCommitInfo'];
    const code = names.map((n) => extractFunction(srcAll, n)).join('\n');
    globalThis.__fetch = { count: 0, impl: async () => '' };
    const factory = new Function(`
      const CACHE = new Map();
      const MIN_RUN_INTERVAL_MS = 60000;
      const log = () => {};
      const sessionFetchText = async () => { __fetch.count++; return __fetch.impl(); };
      ${decls}
      ${code}
      return { getPrCommitInfo };
    `);
    const { getPrCommitInfo } = factory.call({});
    const pr = { key: 'o/r#9', basePath: '/o/r/pull/9' };
    const page = (sha) => `"headSha":"${sha}" /o/r/pull/9/commits/${sha}`;
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      __fetch.impl = async () => page(HEAD);
      const first = await getPrCommitInfo(pr);
      expect(first.headSha).toBe(HEAD);
      expect(__fetch.count).toBe(1);

      // Within the TTL the cached (old) head is served, no re-fetch.
      const second = await getPrCommitInfo(pr);
      expect(__fetch.count).toBe(1);
      expect(second.headSha).toBe(HEAD);

      // After the TTL a push is seen: the head refreshes to the new SHA.
      now += 61000;
      __fetch.impl = async () => page(OLD);
      const third = await getPrCommitInfo(pr);
      expect(__fetch.count).toBe(2);
      expect(third.headSha).toBe(OLD);

      // A failed fetch is not cached: the next call retries.
      now += 61000;
      __fetch.impl = async () => { throw new Error('boom'); };
      let threw = false;
      try { await getPrCommitInfo(pr); } catch { threw = true; }
      expect(threw).toBe(true);
      __fetch.impl = async () => page(HEAD);
      const afterFail = await getPrCommitInfo(pr);
      expect(afterFail.headSha).toBe(HEAD);
    } finally {
      Date.now = realNow;
    }
  });
});
