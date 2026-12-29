// ==UserScript==
// @name         GitHub PR Files/Lines Count
// @namespace    https://github.com/bxthings/
// @version      0.11.0
// @description  Add changed files/lines to GitHub PR list pages and individual PR pages using your existing GitHub browser session
// @match        https://github.com/*/*/pull/*
// @match        https://github.com/pulls/*
// @grant        GM_addStyle
// @homepageURL  https://github.com/3rd-street-tech/github-pr-triage
// @supportURL   https://github.com/3rd-street-tech/github-pr-triage/issues
// @downloadURL  https://raw.githubusercontent.com/3rd-street-tech/github-pr-triage/main/github-pr-files-lines-count.user.js
// @updateURL    https://raw.githubusercontent.com/3rd-street-tech/github-pr-triage/main/github-pr-files-lines-count.user.js
// ==/UserScript==

(function () {
  'use strict';

  const LOG_PREFIX = '[GhPrCount]';
  const DEBUG = false;
  const CACHE = new Map();
  const MAX_CONCURRENT = 4;
  const MIN_RUN_INTERVAL_MS = 60_000;
  const NAVIGATION_RENDER_DELAY_MS = 900;

  let scheduled = false;
  let lastSeenPageKey = getPageKey();
  const lastRunAtByPageKey = new Map();

  function log(...args) {
    if (DEBUG) console.log(LOG_PREFIX, ...args);
  }

  function warn(...args) {
    if (DEBUG) console.warn(LOG_PREFIX, ...args);
  }

  function error(...args) {
    console.error(LOG_PREFIX, ...args);
  }

  GM_addStyle(`
    .ghprcount-row-stats {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      color: var(--fgColor-muted, #656d76);
      font-size: 12px;
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }

    .ghprcount-row-stats strong {
      color: var(--fgColor-default, #1f2328);
      font-weight: 600;
    }

    .ghprcount-row-stats-inline {
      margin-left: 12px;
    }

    .ghprcount-stack-badge {
      white-space: nowrap;
    }

    .ghprcount-next-badge {
      white-space: nowrap;
      color: var(--fgColor-success, #1a7f37);
      font-weight: 600;
    }

    .ghprcount-row-waiting {
      opacity: 0.55;
    }

    .ghprcount-verdict-badge {
      white-space: nowrap;
    }

    .ghprcount-verdict-approved {
      color: var(--fgColor-success, #1a7f37);
    }

    .ghprcount-verdict-changes {
      color: var(--fgColor-danger, #cf222e);
      font-weight: 600;
    }

    .ghprcount-conflict-badge {
      color: var(--fgColor-danger, #cf222e);
      font-weight: 600;
      white-space: nowrap;
    }

    #ghprcount-rush-toggle {
      position: fixed;
      left: 12px;
      bottom: 12px;
      z-index: 999999;
      padding: 6px 10px;
      background: var(--bgColor-default, white);
      border: 1px solid var(--borderColor-default, #d1d9e0);
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
      font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--fgColor-default, #1f2328);
      cursor: pointer;
    }

    .ghprcount-row-metadata {
      display: flex;
      align-items: center;
    }

    .ghprcount-tab-label {
      margin-left: 0;
    }

    .ghprcount-lines-text,
    .ghprcount-changed-text {
      white-space: pre;
    }

    #ghprcount-debug-badge {
      position: fixed;
      right: 12px;
      bottom: 12px;
      z-index: 999999;
      padding: 8px 10px;
      background: var(--bgColor-default, white);
      border: 2px solid #0969da;
      border-radius: 8px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
      font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: #0969da;
      max-width: 420px;
    }
  `);

  function getPageKey() {
    return `${location.pathname}${location.search}`;
  }

  function ensureBadge() {
    if (!DEBUG) return null;

    let badge = document.getElementById('ghprcount-debug-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'ghprcount-debug-badge';
      badge.textContent = '[GhPrCount] booting';
      document.body.appendChild(badge);
    }
    return badge;
  }

  function setBadge(text, isError = false) {
    const badge = ensureBadge();
    if (!badge) return;

    badge.textContent = `${LOG_PREFIX} ${text}`;
    badge.style.borderColor = isError ? '#cf222e' : '#0969da';
    badge.style.color = isError ? '#cf222e' : '#0969da';
  }

  function formatNumber(n) {
    return new Intl.NumberFormat().format(n ?? 0);
  }

  function isIndividualPrPage() {
    return /^\/[^/]+\/[^/]+\/pull\/\d+/.test(location.pathname);
  }

  function isPullListPage() {
    return /^\/pulls(\/.*)?$/.test(location.pathname);
  }

  function parsePrFromPath(pathname) {
    const m = pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
    if (!m) return null;
    return {
      owner: m[1],
      repo: m[2],
      number: m[3],
      key: `${m[1]}/${m[2]}#${m[3]}`,
      basePath: `/${m[1]}/${m[2]}/pull/${m[3]}`
    };
  }

  function parsePrFromHref(href) {
    try {
      const url = new URL(href, location.origin);
      return parsePrFromPath(url.pathname);
    } catch {
      return null;
    }
  }

  async function sessionFetchText(url) {
    log('sessionFetchText start', url);

    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XMLHttpRequest'
      }
    });

    const text = await response.text();

    log('sessionFetchText response', {
      url,
      status: response.status,
      contentType: response.headers.get('content-type'),
      preview: text.slice(0, 400)
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} for ${url}`);
    }

    return text;
  }

  function parseHtml(html) {
    return new DOMParser().parseFromString(html, 'text/html');
  }

  function extractLineSummary(text) {
    const normalized = text.replace(/\s+/g, ' ').trim();
    const match = normalized.match(/Lines changed:\s*([\d,]+)\s+additions?\s*&\s*([\d,]+)\s+deletions?/i);
    if (!match) return null;

    return {
      additions: Number(match[1].replace(/,/g, '')),
      deletions: Number(match[2].replace(/,/g, '')),
      summaryText: `Lines changed: ${match[1]} additions & ${match[2]} deletions`
    };
  }

  function parseFileLineChangeEntries(doc) {
    const texts = [
      ...doc.querySelectorAll('div, span, strong, h1, h2, h3, p, a, nav, summary')
    ]
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .filter((text) => text.includes('Lines changed:'));

    const entries = [];
    const seenSummaryTexts = new Set();

    for (const text of texts) {
      const extracted = extractLineSummary(text);
      if (!extracted) continue;

      if (seenSummaryTexts.has(extracted.summaryText)) continue;
      seenSummaryTexts.add(extracted.summaryText);

      entries.push(extracted);
    }

    return entries;
  }

  function parseChangedFileCount(doc, lineEntries) {
    const candidates = [
      ...doc.querySelectorAll('div, span, strong, p, summary')
    ]
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);

    for (const text of candidates) {
      const viewedMatch =
        text.match(/^(\d+)\s*\/\s*(\d+)\s+viewed$/i) ||
        text.match(/^(\d+)\s+of\s+(\d+)\s+files?\s+viewed$/i);

      if (viewedMatch) {
        return Number(viewedMatch[2]);
      }
    }

    return lineEntries.length;
  }

  function extractCountsFromDocument(doc) {
    const lineEntries = parseFileLineChangeEntries(doc);
    log('extractCountsFromDocument lineEntries', lineEntries);

    if (!lineEntries.length) {
      return null;
    }

    const additions = lineEntries.reduce((sum, entry) => sum + entry.additions, 0);
    const deletions = lineEntries.reduce((sum, entry) => sum + entry.deletions, 0);
    const changedFiles = parseChangedFileCount(doc, lineEntries);

    const result = {
      changedFiles,
      additions,
      deletions
    };

    log('extractCountsFromDocument aggregated result', result);
    return result;
  }

  async function getPrCounts(pr) {
    if (CACHE.has(pr.key)) {
      log('getPrCounts cache hit', pr.key);
      return CACHE.get(pr.key);
    }

    const promise = (async () => {
      const html = await sessionFetchText(`${pr.basePath}/files`);
      const doc = parseHtml(html);
      const counts = extractCountsFromDocument(doc);

      if (!counts) {
        throw new Error(`Could not extract counts from ${pr.basePath}/files`);
      }

      return {
        ...counts,
        changedLines: (counts.additions ?? 0) + (counts.deletions ?? 0)
      };
    })();

    CACHE.set(pr.key, promise);

    try {
      const result = await promise;
      log('getPrCounts resolved', pr.key, result);
      return result;
    } catch (err) {
      CACHE.delete(pr.key);
      throw err;
    }
  }

  function extractCommitShas(html) {
    // Commit SHAs appear in a PR's commits-page HTML in two places, both in
    // oldest-first document order (verified against the REST API on a live
    // public PR): "oid" fields in the embedded JSON payload, and
    // /pull/<n>/commits/<sha> links. Merge both streams by position and
    // de-duplicate, preserving order.
    const found = [];
    const patterns = [
      /\/pull\/\d+\/commits\/([0-9a-f]{40})/g,
      /oid\\?"\s*:\s*\\?"([0-9a-f]{40})/g
    ];

    for (const pattern of patterns) {
      let m;
      while ((m = pattern.exec(html)) !== null) {
        found.push({ index: m.index, sha: m[1] });
      }
    }

    found.sort((a, b) => a.index - b.index);

    const seen = new Set();
    const shas = [];
    for (const entry of found) {
      if (seen.has(entry.sha)) continue;
      seen.add(entry.sha);
      shas.push(entry.sha);
    }

    return shas;
  }

  function extractHeadSha(html, commitShas) {
    // The commits page payload carries an explicit headSha; fall back to the
    // last commit in document order (the list is oldest-first).
    const m = html.match(/\\?"headSha\\?"\s*:\s*\\?"([0-9a-f]{40})/);
    if (m) return m[1];

    return commitShas.length ? commitShas[commitShas.length - 1] : null;
  }

  function truncateAtHead(commitShas, headSha) {
    // Anything extracted past the head commit is not part of this PR's
    // history (the list is oldest-first): stray SHA references elsewhere on
    // the page must not invent stack relationships.
    if (!headSha) return commitShas;
    const headIdx = commitShas.indexOf(headSha);
    return headIdx >= 0 ? commitShas.slice(0, headIdx + 1) : commitShas;
  }

  async function getPrCommitInfo(pr) {
    const cacheKey = `${pr.key}#commits`;

    if (CACHE.has(cacheKey)) {
      log('getPrCommitInfo cache hit', cacheKey);
      return CACHE.get(cacheKey);
    }

    const promise = (async () => {
      const html = await sessionFetchText(`${pr.basePath}/commits`);
      const extracted = extractCommitShas(html);
      const headSha = extractHeadSha(html, extracted);
      const commitShas = truncateAtHead(extracted, headSha);

      return { commitShas, headSha };
    })();

    CACHE.set(cacheKey, promise);

    try {
      const result = await promise;
      log('getPrCommitInfo resolved', cacheKey, result);
      return result;
    } catch (err) {
      CACHE.delete(cacheKey);
      throw err;
    }
  }

  function indexReviewAnchors(html) {
    // One pass over the page building its tag-stripped text and
    // recording anchor positions in both coordinate systems: raw HTML
    // offsets (for link extraction) and stripped-text offsets (for
    // phrase search and event ordering). Review anchors are deduped by
    // id, first copy wins — the page can render the same block twice
    // (verified on microsoft/vscode#300000, where review 3909527068's
    // anchor appears at two offsets). blockAnchors records EVERY
    // id-bearing tag (the dismissal rule needs any intervening
    // id-bearing element to disqualify, including block types known
    // only by their id), while blockStarts records only ids matching
    // a timeline-item pattern (review, event, comment, issue, thread,
    // and the GraphQL node-id forms IC_/PRR_/PR_ seen on the live
    // page) and bounds the verdict window so a following timeline
    // item cannot supply this block's phrase or label.
    const anchors = [];
    const blockAnchors = [];
    const blockStarts = [];
    const seen = new Set();
    // (Numeric patterns are end-anchored: pullrequestreview-<id>-permalink
    // is part of its own block's header, not a new block.)
    const BLOCK_START_RE = /^(?:pullrequestreview-\d+$|event-\d+$|issuecomment-\d+$|issue-\d+$|commitcomment-\d+$|review-thread-or-comment-id-|IC_kw|PRR_kw|PR_kw)/;
    let text = '';
    let last = 0;
    const tagRe = /<[^>]+>/g;
    let tm;
    while ((tm = tagRe.exec(html)) !== null) {
      text += html.slice(last, tm.index) + ' ';
      const tag = tm[0];

      const anyId = tag.match(/id="([^"]+)"/);
      if (anyId) {
        // Every id-bearing tag is a potential block boundary for the
        // dismissal rule: kinds are 'review' and 'event'; anything
        // else (comments, issues, thread containers, and block types
        // this script does not know by name) is 'other' and still
        // breaks a dismissal's header position.
        const kind = anyId[1].startsWith('pullrequestreview-')
          ? 'review'
          : anyId[1].startsWith('event-') ? 'event' : 'other';
        blockAnchors.push({ kind, textIndex: text.length });
        if (BLOCK_START_RE.test(anyId[1])) {
          blockStarts.push({ textIndex: text.length });
        }

        const reviewId = tag.match(/id="pullrequestreview-(\d+)"/);
        if (reviewId && !seen.has(reviewId[1])) {
          seen.add(reviewId[1]);
          anchors.push({ id: reviewId[1], rawIndex: tm.index, textIndex: text.length });
        }
      }

      last = tm.index + tm[0].length;
    }
    text += html.slice(last);

    return { text, anchors, blockAnchors, blockStarts };
  }

  function parseReviewHeader(textWindow) {
    // The verdict phrase in a review block's header names the reviewer
    // ("<user> approved these changes"). Take the EARLIEST of the
    // three phrases in the window: the header precedes the body, so
    // the first phrase is the block's own verdict, and a body quoting
    // an earlier verdict ("note: bob approved these changes, but...")
    // cannot invert or steal it. The caller passes only the header
    // region (see extractReviews for how it is bounded).
    const phrases = [
      { re: /([A-Za-z0-9-]+(?:\[bot\])?)\s+approved\s+these\s+changes/, state: 'APPROVED' },
      { re: /([A-Za-z0-9-]+(?:\[bot\])?)\s+requested\s+changes/, state: 'CHANGES_REQUESTED' },
      { re: /([A-Za-z0-9-]+(?:\[bot\])?)\s+commented/, state: 'COMMENTED' }
    ];

    let best = null;
    for (const p of phrases) {
      const m = textWindow.match(p.re);
      if (m && (!best || m.index < best.index)) {
        best = { reviewer: m[1], state: p.state, index: m.index, length: m[0].length };
      }
    }

    return best;
  }

  function extractReviewCommit(html, anchor, nextRawIndex) {
    // The commit the verdict was submitted on: the block's "View
    // reviewed changes" link, which points at /pull/<n>/files/<sha>.
    // The search is bounded by the next review's anchor as well as by
    // ~6,000 raw characters (the link sits within ~5,000 on the
    // verified live example), so a block with no link of its own can
    // never steal a later REVIEW block's commit. (Non-review content
    // inside the window — a comment quoted within this block, say —
    // is not bounded away; the fallbacks below can pick a files link
    // from it.) Within the window, prefer a files link whose own
    // anchor text is the reviewed-changes label; fall back to the
    // window's first files link, then its first commits link. Returns
    // null when the block carries no commit link.
    const end = Math.min(anchor.rawIndex + 6000, nextRawIndex == null ? Infinity : nextRawIndex);
    const segment = html.slice(anchor.rawIndex, end);
    const linkRe = /href="[^"]*\/pull\/\d+\/files\/([0-9a-f]{40})"/g;
    let lm;
    let firstSha = null;
    while ((lm = linkRe.exec(segment)) !== null) {
      if (!firstSha) firstSha = lm[1];
      const tagEnd = segment.indexOf('>', lm.index);
      const close = tagEnd >= 0 ? segment.indexOf('</a>', tagEnd) : -1;
      const anchorText = tagEnd >= 0 && close >= 0 && close - tagEnd < 500
        ? segment.slice(tagEnd + 1, close).replace(/<[^>]+>/g, ' ')
        : '';
      if (/view\s+reviewed\s+changes/i.test(anchorText)) return lm[1];
    }
    if (firstSha) return firstSha;

    const cm = segment.match(/\/pull\/\d+\/commits\/([0-9a-f]{40})/);
    return cm ? cm[1] : null;
  }

  function extractReviews(html) {
    // Review verdicts live in the conversation page's timeline as
    // blocks anchored by id="pullrequestreview-<id>". Verified against
    // the REST API on a live public PR (microsoft/vscode#300000): the
    // approval block for review 3910041141 shows "roblourens approved
    // these changes" and its "View reviewed changes" link carries
    // 92425b9160a60ef2e8b5dca749cb01d3669b8404 — exactly the review's
    // commit_id in the API. Returns [{ reviewId, reviewer, state,
    // commitSha }] in document order, including DISMISSED entries from
    // dismissal timeline items.
    //
    // A block yields a verdict only when its header checks out
    // structurally, in stripped-text coordinates measured on the live
    // fixture (phrase at 86, label at 338, phrase-to-label gap 181):
    //   - the "View reviewed changes" label appears within 1,000
    //     characters of the block's anchor (a block with no label in
    //     range yields nothing — there is no fallback window into the
    //     body);
    //   - the verdict phrase appears within the first 300 characters
    //     (the header's opening: avatar, name, phrase);
    //   - the phrase ends within 400 characters before the label
    //     (the date sits between them).
    // Anything failing a bound is skipped, so the failure direction
    // is a missed verdict, not an invented one. Residual, stated
    // plainly: a verdict-less block whose body opens (within its
    // first 300 characters) by quoting a verdict phrase, with the
    // label text quoted within 400 characters after it, would be
    // misread as a verdict — no purely textual bound separates that
    // from a real header. Text from any FOLLOWING timeline item is
    // excluded by the block-start bound below; a following item whose
    // id matches no known timeline pattern would not be.
    const { text, anchors, blockAnchors, blockStarts } = indexReviewAnchors(html);
    const events = [];

    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      const nextAnchor = i + 1 < anchors.length ? anchors[i + 1] : null;
      const nextStart = blockStarts.find((b) => b.textIndex > anchor.textIndex);
      const windowEnd = Math.min(
        anchor.textIndex + 1500,
        nextAnchor ? nextAnchor.textIndex : Infinity,
        nextStart ? nextStart.textIndex : Infinity
      );
      const windowText = text.slice(anchor.textIndex, windowEnd);
      const labelAt = windowText.search(/view\s+reviewed\s+changes/i);
      if (labelAt < 0 || labelAt > 1000) continue;

      const header = parseReviewHeader(windowText.slice(0, labelAt));
      if (!header) continue;
      if (header.index >= 300) continue;
      if (labelAt - (header.index + header.length) > 400) continue;

      events.push({
        pos: anchor.textIndex,
        entry: {
          reviewId: anchor.id,
          reviewer: header.reviewer.replace(/\[bot\]$/, ''),
          state: header.state,
          commitSha: extractReviewCommit(html, anchor, nextAnchor ? nextAnchor.rawIndex : null)
        }
      });
    }

    // Dismissals are separate timeline items ("<user> dismissed
    // <reviewer>'s stale review"). The rule the code enforces: a
    // dismissal phrase counts only when the nearest preceding
    // id-bearing tag is an event anchor and the phrase starts within
    // 300 stripped-text characters after it. Any other id-bearing tag
    // in between disqualifies it — another block (review, comment, or
    // a type known only by its id), and also an id-bearing element
    // INSIDE the same event item before its text (the live page is
    // full of intra-block ids: permalinks, tooltips, icon buttons).
    // That direction fails safe: genuine dismissals are missed, and a
    // dismissed verdict then keeps standing. The phrasing itself is PATTERN-UNVERIFIED against a
    // live page (no public dismissal example was available when this
    // was written); if the real wording differs, dismissals are missed
    // and a dismissed verdict keeps standing. The summarizer's
    // DISMISSED handling is unit-tested independently.
    const dismissRe = /([A-Za-z0-9-]+(?:\[bot\])?)\s+dismissed\s+([A-Za-z0-9-]+(?:\[bot\])?)['\u2019]s\s+(?:stale\s+)?review/g;
    let dm;
    while ((dm = dismissRe.exec(text)) !== null) {
      let nearest = null;
      for (const b of blockAnchors) {
        if (b.textIndex > dm.index) break;
        nearest = b;
      }
      if (!nearest || nearest.kind !== 'event') continue;
      if (dm.index - nearest.textIndex > 300) continue;

      events.push({
        pos: dm.index,
        entry: {
          reviewId: null,
          reviewer: dm[2].replace(/\[bot\]$/, ''),
          state: 'DISMISSED',
          commitSha: null
        }
      });
    }

    events.sort((a, b) => a.pos - b.pos);
    return events.map((e) => e.entry);
  }

  function summarizeVerdicts(reviews, headSha) {
    // Reduce a PR's reviews (in document order) to the standing verdict.
    // Per reviewer (keyed case-insensitively; logins are), the latest
    // verdict-bearing review stands; a DISMISSED entry clears that
    // reviewer's standing verdict (a dismissal removes the review's
    // effect); COMMENTED never affects the decision. Changes requested
    // dominates approval, mirroring GitHub's review decision. A verdict
    // is current when its commit is the PR's current head; the summary
    // counts as current when at least one standing verdict of the
    // decisive state is current (a verdict whose commit could not be
    // extracted counts as not current). Returns null when no verdict
    // stands, else { state, current, perReviewer }.
    const standing = new Map();

    for (const review of reviews || []) {
      if (!review || !review.reviewer) continue;
      const key = review.reviewer.toLowerCase();

      if (review.state === 'DISMISSED') {
        standing.delete(key);
        continue;
      }
      if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED') continue;

      standing.set(key, {
        reviewer: review.reviewer,
        state: review.state,
        commitSha: review.commitSha || null,
        current: !!(review.commitSha && headSha && review.commitSha === headSha)
      });
    }

    if (!standing.size) return null;

    const perReviewer = [...standing.values()];
    const state = perReviewer.some((v) => v.state === 'CHANGES_REQUESTED')
      ? 'CHANGES_REQUESTED'
      : 'APPROVED';
    const current = perReviewer.some((v) => v.state === state && v.current);

    return { state, current, perReviewer };
  }

  function extractMergeState(html) {
    // GitHub's merge box states mergeability in two long-standing
    // phrases; anything else (including no phrase at all) is unknown
    // and returns null, so the failure direction is a missing badge,
    // never an invented state. Only whitespace is normalized first,
    // because the rendered phrase can be split across lines or extra
    // spaces; a phrase split by markup is not handled. When BOTH
    // phrases occur, the one whose LAST occurrence is later in the
    // document wins: the merge box renders last on the page, so its
    // phrase wins over any earlier quote of the other phrase.
    if (!html) return null;
    const normalized = html.replace(/\s+/g, ' ').toLowerCase();
    const conflictIdx = normalized.lastIndexOf('this branch has conflicts that must be resolved');
    const cleanIdx = normalized.lastIndexOf('this branch has no conflicts with the base branch');
    if (conflictIdx === -1 && cleanIdx === -1) return null;
    return conflictIdx > cleanIdx ? 'conflict' : 'clean';
  }

  function mergeStateFromConversation(html) {
    // The merge box renders after the timeline, so the phrase search
    // is bounded to the raw HTML after the last review/comment anchor:
    // a comment quoting the merge-box phrase must not invent a
    // conflict. With no anchor at all, the whole document is the tail.
    if (!html) return null;
    const lastReview = html.lastIndexOf('pullrequestreview-');
    const lastComment = html.lastIndexOf('issuecomment-');
    const cut = Math.max(lastReview, lastComment);
    const tail = cut >= 0 ? html.slice(cut) : html;
    return extractMergeState(tail);
  }

  function resolveFragmentMergeState(html) {
    // Decide what a /merge response may assert. A true merge-box
    // fragment contains no timeline anchors, and its bounded result
    // is final. A response WITH anchors is not a fragment at all —
    // the endpoint redirected to the full conversation page — so it
    // is held to the conversation page's rule: only 'clean' is
    // accepted from it. A 'conflict' read from an anchored page is
    // discarded (null), because the tail bound starts AT the last
    // anchor, so a phrase quoted inside that last block is in the
    // tail and, with no genuine merge-box phrase after it, would be
    // the tail's last occurrence and invent a conflict. Discarding
    // costs a badge when a redirected page's genuine merge box does
    // say conflicts — the safe direction.
    if (!html) return null;
    const state = mergeStateFromConversation(html);
    const anchored = html.includes('pullrequestreview-') || html.includes('issuecomment-');
    if (anchored) return state === 'clean' ? 'clean' : null;
    return state;
  }

  const VERDICT_FETCHED_AT = new Map();
  const CONVO_HTML = new Map();
  const VERDICT_IN_FLIGHT = new Set();

  async function getPrVerdict(pr, headSha) {
    // One conversation-page fetch per (PR, head), shared while in
    // flight like the other fetchers, but with a time dimension they
    // don't need: verdicts change when a review ARRIVES, with the head
    // unchanged, so a completed verdict is only trusted for
    // MIN_RUN_INTERVAL_MS (the script's existing rerun throttle) and
    // then re-fetched. The cache key carries the head SHA, so a push
    // also re-fetches under a new key.
    const cacheKey = `${pr.key}#verdict#${headSha || 'nohead'}`;
    const fetchedAt = VERDICT_FETCHED_AT.get(cacheKey) || 0;
    const fresh = Date.now() - fetchedAt < MIN_RUN_INTERVAL_MS;

    if (CACHE.has(cacheKey) && (VERDICT_IN_FLIGHT.has(cacheKey) || fresh)) {
      log('getPrVerdict cache hit', cacheKey);
      return CACHE.get(cacheKey);
    }
    CACHE.delete(cacheKey);
    VERDICT_IN_FLIGHT.add(cacheKey);

    const promise = (async () => {
      const html = await sessionFetchText(`${pr.basePath}`);
      // Stash keyed by (PR, head): a stash from a different head is
      // simply absent for getPrMergeState, which looks the stash up
      // with its own headSha argument.
      CONVO_HTML.set(`${pr.key}#${headSha || 'nohead'}`, html);
      return summarizeVerdicts(extractReviews(html), headSha);
    })();

    CACHE.set(cacheKey, promise);

    try {
      const result = await promise;
      VERDICT_FETCHED_AT.set(cacheKey, Date.now());
      log('getPrVerdict resolved', cacheKey, result);
      return result;
    } catch (err) {
      CACHE.delete(cacheKey);
      VERDICT_FETCHED_AT.delete(cacheKey);
      throw err;
    } finally {
      VERDICT_IN_FLIGHT.delete(cacheKey);
    }
  }

  const MERGE_FETCHED_AT = new Map();
  const MERGE_IN_FLIGHT = new Set();

  async function getPrMergeState(pr, headSha) {
    // Mirrors getPrVerdict's caching pattern: one fetch per (PR, head),
    // shared while in flight, trusted only for MIN_RUN_INTERVAL_MS
    // (merge state can change without a push to this branch, e.g. when
    // the base branch moves), re-fetched under a new key on a push.
    // Authority split: (a) the conversation HTML the verdict pass
    // already fetched and stashed in CONVO_HTML (keyed by PR and head,
    // so a stash from a different head is simply absent), read through
    // the tail-bounded mergeStateFromConversation — but the
    // conversation page alone can NEVER produce the badge: only a
    // 'clean' result is accepted from it (a wrong clean only ever
    // costs a badge, the safe direction), while a conversation-derived
    // 'conflict' is only a hint, because a comment quoting the phrase
    // must not invent a conflict; (b) on 'conflict' or null from the
    // conversation, the /merge response decides, read through
    // resolveFragmentMergeState — a true fragment (no timeline
    // anchors) is final, while a redirected full page (anchors
    // present) is held to the same clean-only rule as the
    // conversation page, since the tail bound cannot exclude a quote
    // inside the last anchored block. The /merge
    // fragment is auth-gated (unauthenticated it 302-redirects to the
    // PR page), so its content is unverifiable from this environment;
    // it is read with the same session fetch as every other surface.
    // A null result means unknown -> no badge.
    const cacheKey = `${pr.key}#merge#${headSha || 'nohead'}`;
    const fetchedAt = MERGE_FETCHED_AT.get(cacheKey) || 0;
    const fresh = Date.now() - fetchedAt < MIN_RUN_INTERVAL_MS;

    if (CACHE.has(cacheKey) && (MERGE_IN_FLIGHT.has(cacheKey) || fresh)) {
      log('getPrMergeState cache hit', cacheKey);
      return CACHE.get(cacheKey);
    }
    CACHE.delete(cacheKey);
    MERGE_IN_FLIGHT.add(cacheKey);

    const promise = (async () => {
      const stashKey = `${pr.key}#${headSha || 'nohead'}`;
      if (CONVO_HTML.has(stashKey)) {
        const fromConvo = mergeStateFromConversation(CONVO_HTML.get(stashKey));
        if (fromConvo === 'clean') return 'clean';
      }

      const html = await sessionFetchText(`${pr.basePath}/merge`);
      return resolveFragmentMergeState(html);
    })();

    CACHE.set(cacheKey, promise);

    try {
      const result = await promise;
      MERGE_FETCHED_AT.set(cacheKey, Date.now());
      log('getPrMergeState resolved', cacheKey, result);
      return result;
    } catch (err) {
      CACHE.delete(cacheKey);
      MERGE_FETCHED_AT.delete(cacheKey);
      throw err;
    } finally {
      MERGE_IN_FLIGHT.delete(cacheKey);
    }
  }

  function buildStacks(entries) {
    // entries: [{ key, number, headSha, commitShas }]
    //
    // PR B is stacked on PR A when A's head SHA appears in B's commit list.
    // When several listed PRs qualify, B's parent is the one whose head
    // appears latest in B's list: the closest ancestor that is itself a
    // listed PR. Returns a Map of key -> { parentKey, parentNumber,
    // position, length } for every PR in a chain of length >= 2, where
    // position/length describe the longest chain passing through that PR
    // (so two PRs branching off one parent each get their own chain).
    const byHead = new Map();
    for (const e of entries) {
      if (e.headSha && !byHead.has(e.headSha)) byHead.set(e.headSha, e);
    }

    const byKey = new Map(entries.map((e) => [e.key, e]));

    const parentOf = new Map();
    for (const e of entries) {
      if (!e.headSha || !Array.isArray(e.commitShas)) continue;

      let parent = null;
      let parentIdx = -1;

      e.commitShas.forEach((sha, idx) => {
        if (sha === e.headSha) return;
        const candidate = byHead.get(sha);
        if (candidate && candidate.key !== e.key && idx > parentIdx) {
          parent = candidate;
          parentIdx = idx;
        }
      });

      if (parent) parentOf.set(e.key, parent.key);
    }

    const childrenOf = new Map();
    for (const [child, parent] of parentOf) {
      if (!childrenOf.has(parent)) childrenOf.set(parent, []);
      childrenOf.get(parent).push(child);
    }

    function depthOf(key) {
      // 1-based position from the chain root; null when a cycle is detected.
      const seen = new Set();
      let depth = 1;
      let cur = key;

      while (parentOf.has(cur)) {
        if (seen.has(cur)) return null;
        seen.add(cur);
        cur = parentOf.get(cur);
        depth += 1;
      }

      return depth;
    }

    function heightOf(key, seen) {
      // Longest downward path starting at key (1 = no children).
      if (seen.has(key)) return 0;
      const next = new Set(seen);
      next.add(key);

      const kids = childrenOf.get(key) || [];
      if (!kids.length) return 1;

      return 1 + Math.max(...kids.map((k) => heightOf(k, next)));
    }

    const result = new Map();

    for (const e of entries) {
      const depth = depthOf(e.key);
      if (depth === null) continue;

      const length = depth + heightOf(e.key, new Set()) - 1;
      if (length < 2) continue;

      const parentKey = parentOf.get(e.key) || null;

      result.set(e.key, {
        parentKey,
        parentNumber: parentKey ? byKey.get(parentKey).number : null,
        position: depth,
        length
      });
    }

    return result;
  }

  function computeChainRoles(stacks) {
    // stacks: the Map returned by buildStacks (chain members only).
    // Within a chain, exactly the members with no listed parent can land
    // next; every member above one of those is waiting on its parent.
    // Returns a Map of key -> { next, waiting }. Branching is fine: a
    // shared parent is next-to-land for both of its sub-chains, and both
    // children are waiting on it.
    const roles = new Map();

    for (const [key, info] of stacks) {
      if (!info) continue;
      roles.set(key, info.parentKey
        ? { next: false, waiting: true }
        : { next: true, waiting: false });
    }

    return roles;
  }

  function extractLineSummariesFromHtml(html) {
    // Diff summaries in GitHub's HTML come in two phrasings:
    //   "Lines changed: A additions & D deletions" — the phrasing the
    //     files-changed extractor above is built on
    //   "N changes: A additions & D deletion" — per-file screen-reader text,
    //     found in the compare view's file-list fragment; its per-file
    //     entries were verified to sum exactly to the compare .diff totals
    //     on a live public comparison
    // Returns summed counts in the same shape as getPrCounts, or null when
    // no summary is present. Files with no line changes (binary, mode-only,
    // pure renames) carry no summary and are not counted, and a comparison
    // large enough for GitHub to paginate the fragment would be summed
    // from the files present — the same class of limitation as the
    // files-changed counts above.
    let entries = [
      ...html.matchAll(/Lines changed:\s*([\d,]+)\s+additions?\s*(?:&|&amp;)\s*([\d,]+)\s+deletions?/gi)
    ].map((m) => ({ additions: m[1], deletions: m[2] }));

    if (!entries.length) {
      entries = [
        ...html.matchAll(/[\d,]+\s+changes?:\s*([\d,]+)\s+additions?\s*(?:&|&amp;)\s*([\d,]+)\s+deletions?/gi)
      ].map((m) => ({ additions: m[1], deletions: m[2] }));
    }

    if (!entries.length) return null;

    let additions = 0;
    let deletions = 0;
    for (const entry of entries) {
      additions += Number(entry.additions.replace(/,/g, ''));
      deletions += Number(entry.deletions.replace(/,/g, ''));
    }

    return {
      changedFiles: entries.length,
      additions,
      deletions,
      changedLines: additions + deletions
    };
  }

  function findCompareFileListUrl(html, pr, range) {
    // The compare page defers its diff to a file-list fragment. Use the URL
    // GitHub wires into the page when present; fall back to the fragment
    // path directly (verified live) when it is not.
    const m = html.match(/src="([^"]*\/compare\/file-list\?[^"]*)"/);
    if (m) return m[1].replace(/&amp;/g, '&');

    return `/${pr.owner}/${pr.repo}/compare/file-list?range=${range}`;
  }

  async function getOwnCounts(pr, parentHeadSha, headSha) {
    // A stacked PR's own counts: the diff between its stack parent's head
    // and its own head, read from the compare view. The three-dot range is
    // exact here, not approximate: stack detection only fires when the
    // parent's head is an ancestor of this head, so the merge base of the
    // two is the parent head itself. (When a parent is rebased away, its
    // new head no longer appears in this PR's commits, no stack is
    // detected, and no own count is shown.) The cache key carries both
    // heads, so a push to either branch re-fetches under a new key.
    const cacheKey = `${pr.key}#own#${parentHeadSha}...${headSha}`;

    if (CACHE.has(cacheKey)) {
      log('getOwnCounts cache hit', cacheKey);
      return CACHE.get(cacheKey);
    }

    const promise = (async () => {
      const range = `${parentHeadSha}...${headSha}`;
      const comparePath = `/${pr.owner}/${pr.repo}/compare/${range}`;

      // The file-list fragment is the verified surface for the diff, so it
      // is tried first; the compare page itself is the fallback for UI
      // variants that render the diff inline.
      const pageHtml = await sessionFetchText(comparePath);
      const fragmentUrl = findCompareFileListUrl(pageHtml, pr, range);
      let own = extractLineSummariesFromHtml(await sessionFetchText(fragmentUrl));

      if (!own) {
        own = extractLineSummariesFromHtml(pageHtml);
      }

      if (!own) {
        throw new Error(`Could not extract own counts from ${comparePath}`);
      }

      return own;
    })();

    CACHE.set(cacheKey, promise);

    try {
      const result = await promise;
      log('getOwnCounts resolved', cacheKey, result);
      return result;
    } catch (err) {
      CACHE.delete(cacheKey);
      throw err;
    }
  }

  async function renderStackInfo(items) {
    // Second pass over the list rows: fetch each PR's commit list (one
    // extra cached fetch per PR), derive stacks from commit ancestry, and
    // re-render the rows that turn out to be stacked. Fork-based stacks
    // keep base=main, so GitHub's UI shows no stack structure; ancestry is
    // the only place the relationship exists.
    try {
      const infos = new Map();

      await runWithConcurrency(
        items,
        async (item) => {
          try {
            infos.set(item.pr.key, await getPrCommitInfo(item.pr));
          } catch (err) {
            log('renderStackInfo: commit fetch failed', item.pr.key, err);
          }
        },
        MAX_CONCURRENT
      );

      // Stacks only make sense within a single repository.
      const groups = new Map();
      for (const item of items) {
        const repoKey = `${item.pr.owner}/${item.pr.repo}`;
        if (!groups.has(repoKey)) groups.set(repoKey, []);

        const info = infos.get(item.pr.key);
        groups.get(repoKey).push({
          key: item.pr.key,
          number: item.pr.number,
          headSha: info ? info.headSha : null,
          commitShas: info ? info.commitShas : []
        });
      }

      const stacks = new Map();
      const entryByKey = new Map();
      for (const group of groups.values()) {
        for (const entry of group) entryByKey.set(entry.key, entry);
        for (const [key, stackInfo] of buildStacks(group)) {
          stacks.set(key, stackInfo);
        }
      }

      // Chain roles: the parentless member of each chain is the only one
      // that can land next; members above it are dimmed. The role is kept
      // on the item so later render passes keep the marker, and the
      // stack/own data is stored on the item for later passes (verdicts,
      // sorting) to re-render from.
      const roles = computeChainRoles(stacks);
      for (const item of items) {
        const role = roles.get(item.pr.key) || null;

        item.chainRole = role;
        if (item.row && item.row.classList) {
          // Row elements are GitHub's and can be reused for a different
          // PR across SPA navigation, so a row whose PR is in no chain
          // (any more) must have both classes actively removed, not just
          // left as they were. The classes are also gated on the counts
          // render having succeeded: dimming a row whose stats failed
          // would signal "waiting" with no badge anywhere to explain it.
          item.row.classList.toggle('ghprcount-row-next', !!(role && role.next && item.counts));
          item.row.classList.toggle('ghprcount-row-waiting', !!(role && role.waiting && item.counts));
        }
      }

      // Render the stack badges first; own counts then fill in per row as
      // each compare fetch resolves, so one slow compare cannot hold up
      // the rest of the stack decoration.
      for (const item of items) {
        const stackInfo = stacks.get(item.pr.key);
        if (stackInfo && item.counts) {
          item.stackInfo = stackInfo;
          renderStatsIntoRow(item, item.counts, stackInfo, null, item.chainRole);
        }
      }

      const stackedItems = items.filter((item) => {
        const stackInfo = stacks.get(item.pr.key);
        return stackInfo && stackInfo.parentKey && item.counts;
      });

      await runWithConcurrency(
        stackedItems,
        async (item) => {
          const stackInfo = stacks.get(item.pr.key);
          const parentEntry = entryByKey.get(stackInfo.parentKey);
          const info = infos.get(item.pr.key);

          if (!parentEntry || !parentEntry.headSha || !info || !info.headSha) return;

          try {
            const own = await getOwnCounts(item.pr, parentEntry.headSha, info.headSha);
            item.ownCounts = own;
            renderStatsIntoRow(item, item.counts, stackInfo, own, item.chainRole);
          } catch (err) {
            log('renderStackInfo: own counts failed', item.pr.key, err);
          }
        },
        MAX_CONCURRENT
      );
    } catch (err) {
      log('renderStackInfo failed', err);
    }
  }

  function rushSortLines(item) {
    // The number the rush sort orders by: the PR's own lines when known
    // (stacked PRs), else its cumulative lines. Null when neither is
    // available (the counts fetch failed); such rows sort last.
    if (item.ownCounts && typeof item.ownCounts.changedLines === 'number') {
      return item.ownCounts.changedLines;
    }
    if (item.counts && typeof item.counts.changedLines === 'number') {
      return item.counts.changedLines;
    }
    return null;
  }

  function orderForRushSort(items) {
    // Indices into items, ordered by rush lines ascending, nulls last,
    // original position as the tiebreak throughout (so the sort is
    // stable and equal-sized PRs keep GitHub's order). Restoring is
    // the identity ordering: the caller re-appends rows in their
    // recorded original order.
    return items
      .map((item, index) => ({ index, lines: rushSortLines(item) }))
      .sort((a, b) => {
        if (a.lines === null && b.lines === null) return a.index - b.index;
        if (a.lines === null) return 1;
        if (b.lines === null) return -1;
        if (a.lines !== b.lines) return a.lines - b.lines;
        return a.index - b.index;
      })
      .map((e) => e.index);
  }

  let rushSortOn = false;
  let rushOriginalOrder = new Map();
  let rushItems = [];

  function recordOriginalOrder(items) {
    // Record each parent group's row order the first time those row
    // ELEMENTS are seen, and never overwrite an existing recording
    // with a later order: row elements are GitHub's and can be reused
    // across re-renders while still sitting in OUR sorted order, so
    // re-recording would canonize the sort as the "original" and the
    // restore would restore the sort. Rows genuinely new to a parent
    // are appended to its recording in their current order.
    const groups = new Map();
    for (const item of items) {
      const parent = item.row && item.row.parentElement;
      if (!parent) continue;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(item.row);
    }

    for (const [parent, rows] of groups) {
      // Prune only rows verifiably gone from this parent (their
      // parentElement no longer points at it). A row absent from this
      // render's items but still in the DOM under the parent — a
      // partial render that surfaced only some rows — keeps its
      // recorded place; restore's own guard skips dead rows anyway.
      const recorded = (rushOriginalOrder.get(parent) || [])
        .filter((row) => row.parentElement === parent);
      const merged = [...recorded];
      for (const row of rows) {
        if (!merged.includes(row)) merged.push(row);
      }
      rushOriginalOrder.set(parent, merged);
    }

    // Bound the map across SPA navigations: a recorded parent that is
    // no longer in the document at all (and not part of this render)
    // is dropped with its rows.
    for (const parent of rushOriginalOrder.keys()) {
      if (!groups.has(parent) && parent.isConnected === false) {
        rushOriginalOrder.delete(parent);
      }
    }
  }

  function applyRushSort(items) {
    // Reorder row elements within each shared parent (GitHub's grouped
    // list layouts keep related rows under one parent; reordering
    // across parents would corrupt the grouping). Rows are moved by
    // re-appending, so within a parent they end up after any non-row
    // children; their relative order is what sort and restore control.
    const groups = new Map();
    for (const item of items) {
      const parent = item.row && item.row.parentElement;
      if (!parent) continue;
      if (!groups.has(parent)) groups.set(parent, []);
      groups.get(parent).push(item);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const parent = group[0].row.parentElement;
      for (const idx of orderForRushSort(group)) {
        parent.appendChild(group[idx].row);
      }
    }
  }

  function restoreRushOrder() {
    for (const [parent, rows] of rushOriginalOrder) {
      for (const row of rows) {
        if (row.parentElement === parent) parent.appendChild(row);
      }
    }
    rushOriginalOrder = new Map();
  }

  function ensureRushToggle() {
    // The handler acts on rushItems — the most recent render's items —
    // never on a closure over a superseded render's array, so clicking
    // mid-render still targets the current page's rows.
    let toggle = document.getElementById('ghprcount-rush-toggle');
    if (!toggle) {
      toggle = document.createElement('button');
      toggle.id = 'ghprcount-rush-toggle';
      toggle.type = 'button';
      document.body.appendChild(toggle);
      toggle.onclick = () => {
        rushSortOn = !rushSortOn;
        toggle.textContent = rushSortOn ? 'Rush sort: on' : 'Rush sort: off';
        if (rushSortOn) {
          recordOriginalOrder(rushItems);
          applyRushSort(rushItems);
        } else {
          restoreRushOrder();
        }
      };
    }

    toggle.textContent = rushSortOn ? 'Rush sort: on' : 'Rush sort: off';
    return toggle;
  }

  function removeRushToggle() {
    const toggle = document.getElementById('ghprcount-rush-toggle');
    if (toggle) toggle.remove();
    rushSortOn = false;
    rushOriginalOrder = new Map();
    rushItems = [];
  }

  async function renderVerdictInfo(items) {
    // Third pass over the list rows: fetch each PR's standing verdict
    // (one cached conversation-page fetch per PR, keyed by head) and
    // re-render the rows that have one. Runs after the stack pass so
    // the re-render reuses the stored stack, own-count, and chain-role
    // data instead of dropping those decorations.
    try {
      await runWithConcurrency(
        items,
        async (item) => {
          if (!item.counts) return;

          try {
            const info = await getPrCommitInfo(item.pr);
            if (!info || !info.headSha) return;

            const verdict = await getPrVerdict(item.pr, info.headSha);
            if (!verdict) return;

            item.verdict = verdict;
            renderStatsIntoRow(item, item.counts, item.stackInfo, item.ownCounts, item.chainRole, verdict);
          } catch (err) {
            log('renderVerdictInfo: verdict fetch failed', item.pr.key, err);
          }
        },
        MAX_CONCURRENT
      );
    } catch (err) {
      log('renderVerdictInfo failed', err);
    }
  }

  async function renderConflictInfo(items) {
    // Fourth pass over the list rows: resolve each PR's merge state
    // and badge the rows whose branch conflicts with its base. Runs
    // after the verdict pass so it reuses the conversation HTML that
    // pass stashed in CONVO_HTML, and re-renders from the stored
    // stack, own-count, chain-role, and verdict data instead of
    // dropping those decorations. A 'clean' state is stored but needs
    // no re-render (it renders nothing); an unknown (null) state
    // leaves the row untouched.
    try {
      await runWithConcurrency(
        items,
        async (item) => {
          if (!item.counts) return;

          try {
            const info = await getPrCommitInfo(item.pr);
            if (!info || !info.headSha) return;

            const mergeState = await getPrMergeState(item.pr, info.headSha);
            if (!mergeState) return;

            item.mergeState = mergeState;
            if (mergeState !== 'conflict') return;

            renderStatsIntoRow(item, item.counts, item.stackInfo, item.ownCounts, item.chainRole, item.verdict);
          } catch (err) {
            log('renderConflictInfo: merge state fetch failed', item.pr.key, err);
          }
        },
        MAX_CONCURRENT
      );
    } catch (err) {
      log('renderConflictInfo failed', err);
    }
  }

  function findFilesTab() {
    const selectors = [
      '#prs-files-anchor-tab',
      'a[href$="/changes"]',
      'a[href$="/files"]',
      'a[href*="/changes?"]',
      'a[href*="/files?"]',
      'nav a[href*="/changes"]',
      'nav a[href*="/files"]',
      '[data-testid="pr-files-changed-tab"]',
      'a[data-tab-item="files-changed-tab"]'
    ];

    for (const selector of selectors) {
      const el = document.querySelector(selector);
      log('findFilesTab selector', selector, !!el);
      if (el) return el;
    }

    return null;
  }

  function updateFilesTab(tab, counts) {
    const srLabel = `Files changed (${formatNumber(counts.changedFiles)} files, ${formatNumber(counts.changedLines)} lines)`;

    let labelSpan = tab.querySelector('.ghprcount-tab-label');
    if (!labelSpan) {
      labelSpan = document.createElement('span');
      labelSpan.className = 'ghprcount-tab-label';

      const firstCounter = tab.querySelector('[aria-hidden="true"][class*="CounterLabel"]');
      if (firstCounter) {
        tab.insertBefore(labelSpan, firstCounter);
      } else {
        const visuallyHidden = tab.querySelector('.prc-VisuallyHidden-VisuallyHidden-Q0qSB');
        if (visuallyHidden) {
          tab.insertBefore(labelSpan, visuallyHidden);
        } else {
          tab.appendChild(labelSpan);
        }
      }
    }

    labelSpan.textContent = 'Files ';

    for (const node of Array.from(tab.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        if (
          /files changed/i.test(node.textContent) ||
          /files\s+\d+\s+lines\s+\d+\s+changed/i.test(node.textContent)
        ) {
          node.textContent = '';
        }
      }
    }

    const badges = Array.from(tab.querySelectorAll('[aria-hidden="true"][class*="CounterLabel"]'));
    let filesBadge = badges[0] || null;
    let linesBadge = tab.querySelector('.ghprcount-lines-badge');
    let linesText = tab.querySelector('.ghprcount-lines-text');
    let changedText = tab.querySelector('.ghprcount-changed-text');

    if (!filesBadge) {
      filesBadge = document.createElement('span');
      filesBadge.setAttribute('aria-hidden', 'true');
      filesBadge.setAttribute('data-variant', 'secondary');
      filesBadge.className = 'ml-2 prc-CounterLabel-CounterLabel-X-kRU';
      tab.appendChild(filesBadge);
    }

    filesBadge.textContent = formatNumber(counts.changedFiles);
    filesBadge.title = `${formatNumber(counts.changedFiles)} files changed`;

    if (!linesText) {
      linesText = document.createElement('span');
      linesText.className = 'ghprcount-lines-text';
      tab.appendChild(linesText);
    }
    linesText.textContent = ' Lines ';

    if (!linesBadge) {
      linesBadge = document.createElement('span');
      linesBadge.setAttribute('aria-hidden', 'true');
      linesBadge.setAttribute('data-variant', 'secondary');
      linesBadge.className = 'ml-2 prc-CounterLabel-CounterLabel-X-kRU ghprcount-lines-badge';
      tab.appendChild(linesBadge);
    }

    linesBadge.textContent = formatNumber(counts.changedLines);
    linesBadge.title = `${formatNumber(counts.changedLines)} lines changed`;

    if (!changedText) {
      changedText = document.createElement('span');
      changedText.className = 'ghprcount-changed-text';
      tab.appendChild(changedText);
    }
    changedText.textContent = ' changed';

    const visuallyHidden = tab.querySelector('.prc-VisuallyHidden-VisuallyHidden-Q0qSB');
    if (visuallyHidden) {
      visuallyHidden.textContent = ` (${formatNumber(counts.changedFiles)} files, ${formatNumber(counts.changedLines)} lines)`;
    }

    tab.setAttribute('data-ghprcount', 'true');
    tab.setAttribute('aria-label', srLabel);
  }

  async function renderIndividualPrPage() {
    const pr = parsePrFromPath(location.pathname);
    if (!pr) {
      warn('renderIndividualPrPage: failed to parse PR');
      setBadge('failed to parse individual PR URL', true);
      return;
    }

    setBadge(`loading ${pr.key}`);

    try {
      const counts = await getPrCounts(pr);
      const tab = findFilesTab();

      if (!tab) {
        warn('renderIndividualPrPage: files tab not found');
        setBadge('files tab not found', true);
        return;
      }

      log('renderIndividualPrPage update', {
        key: pr.key,
        originalText: tab.textContent,
        counts
      });

      updateFilesTab(tab, counts);
      setBadge(`updated ${pr.key}: files=${counts.changedFiles}, lines=${counts.changedLines}`);
    } catch (err) {
      error('renderIndividualPrPage failed', pr.key, err);
      setBadge(`individual PR failed: ${err.message || err}`, true);
    }
  }

  function findPullListItems() {
    const anchors = Array.from(document.querySelectorAll('a[href*="/pull/"]'));
    const items = [];
    const seen = new Set();

    for (const a of anchors) {
      const pr = parsePrFromHref(a.href);
      if (!pr) continue;

      const key = pr.key;
      if (seen.has(key)) continue;
      seen.add(key);

      const row =
        a.closest('[role="row"]') ||
        a.closest('tr') ||
        a.closest('li') ||
        a.closest('div[data-testid]') ||
        a.parentElement;

      if (!row) continue;

      items.push({
        pr,
        anchor: a,
        row,
        titleText: (a.textContent || '').trim()
      });
    }

    log('findPullListItems', items.map((item) => ({
      key: item.pr.key,
      href: item.anchor.href,
      titleText: item.titleText
    })));

    return items;
  }

  function findRowMetadataContainer(row) {
    const selectors = [
      '.MetadataContainer-module__container__YDbLz',
      '[class*="MetadataContainer-module__container"]',
      '[class*="metadataContainer"]'
    ];

    for (const selector of selectors) {
      const el = row.querySelector(selector);
      if (el) return el;
    }

    return null;
  }

  function ensureMetadataRowStatsContainer(item) {
    const metadataContainer = findRowMetadataContainer(item.row);
    if (!metadataContainer) return null;

    let metadataCell = metadataContainer.querySelector(':scope > .ghprcount-row-metadata');
    if (!metadataCell) {
      metadataCell = document.createElement('div');
      metadataCell.className = 'Metadata-module__metadata__ocr9n Metadata-module__secondary__RkFvd ghprcount-row-metadata';

      const stats = document.createElement('span');
      stats.className = 'ghprcount-row-stats';
      stats.setAttribute('data-ghprcount', 'true');
      metadataCell.appendChild(stats);

      metadataContainer.insertBefore(metadataCell, metadataContainer.firstChild);
    }

    return metadataCell.querySelector('.ghprcount-row-stats');
  }

  function ensureInlineRowStatsContainer(item) {
    let stats = item.anchor.parentElement?.querySelector(':scope > .ghprcount-row-stats-inline');

    if (!stats) {
      stats = document.createElement('span');
      stats.className = 'ghprcount-row-stats ghprcount-row-stats-inline';
      stats.setAttribute('data-ghprcount', 'true');

      if (item.anchor.parentElement) {
        item.anchor.insertAdjacentElement('afterend', stats);
      } else {
        item.anchor.appendChild(stats);
      }
    }

    return stats;
  }

  function ensureRowStatsContainer(item) {
    const metadataStats = ensureMetadataRowStatsContainer(item);
    if (metadataStats) return metadataStats;

    return ensureInlineRowStatsContainer(item);
  }

  function renderStatsIntoRow(item, counts, stackInfo, ownCounts, chainRole = item.chainRole, verdictInfo = item.verdict, mergeState = item.mergeState) {
    const stats = ensureRowStatsContainer(item);

    let html = `
      <span><strong>${formatNumber(counts.changedFiles)}</strong> files</span>
      <span>•</span>
      <span><strong>${formatNumber(counts.changedLines)}</strong> ${ownCounts ? 'cum' : 'lines'}</span>
    `;

    if (ownCounts) {
      const ownTitle = `Own changes against the stack parent: ${formatNumber(ownCounts.additions)} additions & ${formatNumber(ownCounts.deletions)} deletions across ${formatNumber(ownCounts.changedFiles)} files`;

      html += `
      <span>•</span>
      <span title="${ownTitle}"><strong>${formatNumber(ownCounts.changedLines)}</strong> own</span>
      `;
    }

    if (stackInfo) {
      const badge = stackInfo.parentNumber
        ? `⛓ ${stackInfo.position}/${stackInfo.length} · after #${stackInfo.parentNumber}`
        : `⛓ ${stackInfo.position}/${stackInfo.length}`;
      const title = stackInfo.parentNumber
        ? `Stacked pull request: position ${stackInfo.position} of ${stackInfo.length} in its stack; lands after #${stackInfo.parentNumber}`
        : `Bottom of a ${stackInfo.length}-pull-request stack`;

      html += `
      <span>•</span>
      <span class="ghprcount-stack-badge" title="${title}">${badge}</span>
      `;
    }

    if (chainRole && chainRole.next) {
      html += `
      <span>•</span>
      <span class="ghprcount-next-badge" title="Bottom of its stack: this is the one that can land next">▶ next to land</span>
      `;
    }

    if (verdictInfo) {
      const approved = verdictInfo.state === 'APPROVED';
      const label = approved
        ? (verdictInfo.current ? '✓ approved' : '✓ approved · stale head')
        : (verdictInfo.current ? '✗ changes requested' : '✗ changes requested · stale head');
      const cls = approved ? 'ghprcount-verdict-approved' : 'ghprcount-verdict-changes';
      const detail = verdictInfo.perReviewer.map((v) =>
        `${v.reviewer}: ${v.state === 'APPROVED' ? 'approved' : 'requested changes'} at ${v.commitSha ? v.commitSha.slice(0, 7) : 'unknown commit'} (${v.current ? 'current head' : 'stale head'})`
      ).join('; ');

      html += `
      <span>•</span>
      <span class="ghprcount-verdict-badge ${cls}" title="Standing review verdict — ${detail}">${label}</span>
      `;
    }

    if (mergeState === 'conflict') {
      html += `
      <span>•</span>
      <span class="ghprcount-conflict-badge" title="This branch has conflicts with its base branch that must be resolved before merging">⚠ conflicts</span>
      `;
    }

    stats.innerHTML = html;

    item.row.setAttribute('data-ghprcount-row', 'true');
  }

  async function runWithConcurrency(items, worker, maxConcurrent = 4) {
    const queue = [...items];
    const workers = Array.from({ length: Math.min(maxConcurrent, items.length) }, async () => {
      while (queue.length) {
        const item = queue.shift();
        if (!item) return;
        await worker(item);
      }
    });

    await Promise.all(workers);
  }

  async function renderPullListPage() {
    const items = findPullListItems();

    if (!items.length) {
      removeRushToggle();
      warn('renderPullListPage: no PR rows found');
      setBadge('no PR rows found', true);
      return;
    }

    rushItems = items;

    let ok = 0;
    let failed = 0;
    setBadge(`loading ${items.length} PRs`);

    await runWithConcurrency(
      items,
      async (item) => {
        try {
          const counts = await getPrCounts(item.pr);
          item.counts = counts;
          renderStatsIntoRow(item, counts);
          ok += 1;
          setBadge(`processed ${ok}/${items.length}, failed ${failed}`);
        } catch (err) {
          failed += 1;
          error('renderPullListPage item failed', item.pr.key, err);
          setBadge(`processed ${ok}/${items.length}, failed ${failed}`, failed > 0);
        }
      },
      MAX_CONCURRENT
    );

    await renderStackInfo(items);

    await renderVerdictInfo(items);

    // The conflicts pass runs after the verdict pass: it reuses the
    // conversation HTML the verdict pass stashed in CONVO_HTML, keyed
    // by head. A conversation-derived 'clean' needs no extra fetch;
    // a conversation-derived 'conflict' or an inconclusive tail is
    // decided by the /merge fragment (see getPrMergeState).
    await renderConflictInfo(items);

    // The rush toggle comes last: it reorders rows, so it is offered
    // only once every decoration pass has finished. An active sort is
    // re-applied after a re-render; recordOriginalOrder merges by row
    // element, so re-applying can never overwrite the recorded GitHub
    // order with our own sorted order.
    ensureRushToggle();
    if (rushSortOn) {
      recordOriginalOrder(items);
      applyRushSort(items);
    }

    setBadge(`done: ok=${ok}, failed=${failed}`, failed > 0);
  }

  async function renderPage() {
    ensureBadge();

    log('renderPage start', {
      href: location.href,
      pathname: location.pathname,
      title: document.title
    });

    if (isIndividualPrPage()) {
      removeRushToggle();
      await renderIndividualPrPage();
      return;
    }

    if (isPullListPage()) {
      await renderPullListPage();
      return;
    }

    removeRushToggle();
    setBadge('page type not handled');
  }

  function shouldRunForPage(pageKey, force = false) {
    if (force) return true;

    const lastRunAt = lastRunAtByPageKey.get(pageKey) ?? 0;
    const ageMs = Date.now() - lastRunAt;

    if (ageMs < MIN_RUN_INTERVAL_MS) {
      log('skipping render due to throttle', { pageKey, ageMs, minMs: MIN_RUN_INTERVAL_MS });
      return false;
    }

    return true;
  }

  function markRunForPage(pageKey) {
    lastRunAtByPageKey.set(pageKey, Date.now());
  }

  function scheduleRender(reason, options = {}) {
    const { force = false, delayMs = NAVIGATION_RENDER_DELAY_MS } = options;
    const pageKey = getPageKey();

    if (scheduled) {
      log('scheduleRender skipped; already scheduled', { reason, pageKey });
      return;
    }

    if (!shouldRunForPage(pageKey, force)) {
      return;
    }

    scheduled = true;
    log('scheduleRender queued', { reason, pageKey, force, delayMs });

    setTimeout(async () => {
      scheduled = false;

      const currentPageKey = getPageKey();
      if (!force && !shouldRunForPage(currentPageKey, false)) {
        return;
      }

      try {
        markRunForPage(currentPageKey);
        await renderPage();
        log('render finished', { pageKey: currentPageKey, reason });
      } catch (err) {
        error('scheduled render failed', err);
        setBadge(`render failed: ${err.message || err}`, true);
      }
    }, delayMs);
  }

  function handlePotentialNavigation(reason) {
    const currentPageKey = getPageKey();
    if (currentPageKey === lastSeenPageKey) return;

    log('page changed', { from: lastSeenPageKey, to: currentPageKey, reason });
    lastSeenPageKey = currentPageKey;
    scheduleRender(reason, { force: true, delayMs: NAVIGATION_RENDER_DELAY_MS });
  }

  const originalPushState = history.pushState;
  history.pushState = function (...args) {
    const result = originalPushState.apply(this, args);
    setTimeout(() => handlePotentialNavigation('history.pushState'), 0);
    return result;
  };

  const originalReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    const result = originalReplaceState.apply(this, args);
    setTimeout(() => handlePotentialNavigation('history.replaceState'), 0);
    return result;
  };

  window.addEventListener('popstate', () => {
    handlePotentialNavigation('popstate');
  });

  const observer = new MutationObserver(() => {
    handlePotentialNavigation('mutation');
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  scheduleRender('initial boot', { force: true, delayMs: 800 });
})();
