// ==UserScript==
// @name         GitHub PR Files/Lines Count
// @namespace    https://github.com/3rd-street-tech/
// @version      0.12.0
// @description  Add changed files/lines to GitHub PR list pages and individual PR pages using your existing GitHub browser session
// @match        https://github.com/*
// @noframes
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
  const RESOLVED_COUNTS = new Map();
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

    .ghprcount-move-badge {
      white-space: nowrap;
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
    // The cross-repository dashboard (/pulls, /pulls/*) and a
    // repository's own list (/owner/repo/pulls, or the older
    // /owner/repo/pulls/<author> filter path) both list PR rows.
    return (
      /^\/pulls(\/.*)?$/.test(location.pathname) ||
      /^\/[^/]+\/[^/]+\/pulls(\/[^/]+)?\/?$/.test(location.pathname)
    );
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
      RESOLVED_COUNTS.set(pr.key, result);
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


  function extractPrAuthor(html) {
    // The PR's author login, from the conversation page's embedded
    // payload: a "pullRequest":{ ... "author":{ ... "login":"..." } }
    // object near the payload's start. The author object carries no
    // nested braces before its login, so a brace-bounded match is
    // exact. Search only the ~3,000 characters after the
    // "pullRequest" marker (the payload's own author, not an author
    // mentioned elsewhere on the page). There is deliberately no
    // document-wide fallback: a fallback author object elsewhere in
    // the page (a mention, a repository author) would invent an
    // attribution and a wrong assigned-reviewer mapping; null (no
    // badge) is the safe direction. Returns null when the window
    // yields no login — the whose-move badge then attributes nothing
    // it cannot ground.
    if (!html) return null;

    const authorRe = /"author":\{[^{}]*"login":"([^"]+)"/;
    const marker = html.indexOf('"pullRequest":{');
    if (marker < 0) return null;

    const m = html.slice(marker, marker + 3000).match(authorRe);
    return m ? m[1] : null;
  }

  function indexTimelineSignals(html) {
    // One tag walk over the conversation page, in the style of
    // indexReviewAnchors, building the stripped text and recording
    // timeline signals in stripped-text coordinates (larger = later):
    //   - reviewPosById: Map reviewId -> textIndex for the exact
    //     id="pullrequestreview-<digits>" anchor (the -permalink and
    //     other suffixed variants are different ids and do not count;
    //     first copy wins, as in indexReviewAnchors, because the page
    //     can render the same block twice);
    //   - comments: [{ commenter, pos }] for each exact
    //     id="issuecomment-<digits>" anchor, where the commenter is
    //     read from the RAW segment starting at that tag (the segment
    //     ends at the next review/comment anchor tag or +8,000 raw
    //     characters): the first author anchor in the segment, whose
    //     href is "/<login>" for users or "/apps/<slug>" for apps
    //     (apps keep their slug as the commenter string). A comment
    //     whose segment carries no author anchor is skipped — an
    //     unattributed comment must not move either side's position;
    //   - reviewEngagements: [{ reviewer, reviewId, pos }] for each
    //     exact review anchor, where the reviewer is read from the
    //     RAW segment starting at that tag exactly as for comments
    //     (first author anchor in the segment). This is the fix for
    //     the comment-only-review blind spot (review 5090473700):
    //     a comment-only review's header ("<user> reviewed ...
    //     left a comment") yields no verdict from extractReviews,
    //     so without this list its engagement was invisible and
    //     deriveWhoseMove reported "awaiting first review" for a
    //     reviewer who had already spoken. A review block whose
    //     segment carries no author anchor is skipped, as for
    //     comments;
    //   - commitPosBySha: Map SHA -> the LATEST textIndex at which a
    //     /pull/<n>/commits/<sha> link appears (a commit can be linked
    //     more than once; its latest mention is when it last surfaced
    //     in the timeline).
    const reviewPosById = new Map();
    const commitPosBySha = new Map();
    const reviewAnchors = [];
    const commentAnchors = [];
    const anchorRawIndexes = [];
    let text = '';
    let last = 0;
    const tagRe = /<[^>]+>/g;
    let tm;
    while ((tm = tagRe.exec(html)) !== null) {
      text += html.slice(last, tm.index) + ' ';
      const tag = tm[0];
      const textIndex = text.length;

      const reviewId = tag.match(/id="pullrequestreview-(\d+)"/);
      if (reviewId) {
        if (!reviewPosById.has(reviewId[1])) {
          reviewPosById.set(reviewId[1], textIndex);
          reviewAnchors.push({ id: reviewId[1], rawIndex: tm.index, pos: textIndex });
        }
        anchorRawIndexes.push(tm.index);
      }

      const commentId = tag.match(/id="issuecomment-(\d+)"/);
      if (commentId) {
        commentAnchors.push({ rawIndex: tm.index, pos: textIndex });
        anchorRawIndexes.push(tm.index);
      }

      const commitLink = tag.match(/href="[^"]*\/pull\/\d+\/commits\/([0-9a-f]{40})/);
      if (commitLink) {
        const prev = commitPosBySha.get(commitLink[1]);
        if (prev === undefined || textIndex > prev) {
          commitPosBySha.set(commitLink[1], textIndex);
        }
      }

      last = tm.index + tm[0].length;
    }

    anchorRawIndexes.sort((a, b) => a - b);
    const comments = [];
    for (const anchor of commentAnchors) {
      let end = anchor.rawIndex + 8000;
      for (const rawIndex of anchorRawIndexes) {
        if (rawIndex > anchor.rawIndex) {
          end = Math.min(end, rawIndex);
          break;
        }
      }
      const segment = html.slice(anchor.rawIndex, end);

      let commenter = null;
      const aRe = /<a\b[^>]*>/g;
      let am;
      while ((am = aRe.exec(segment)) !== null) {
        if (!/class="author/.test(am[0])) continue;
        const hm = am[0].match(/href="\/([^"]+)"/);
        if (!hm) continue;
        commenter = hm[1].startsWith('apps/') ? hm[1].slice('apps/'.length) : hm[1];
        break;
      }
      if (commenter) comments.push({ commenter, pos: anchor.pos });
    }

    const reviewEngagements = [];
    for (const anchor of reviewAnchors) {
      let end = anchor.rawIndex + 8000;
      for (const rawIndex of anchorRawIndexes) {
        if (rawIndex > anchor.rawIndex) {
          end = Math.min(end, rawIndex);
          break;
        }
      }
      const segment = html.slice(anchor.rawIndex, end);

      let reviewer = null;
      const aRe = /<a\b[^>]*>/g;
      let am;
      while ((am = aRe.exec(segment)) !== null) {
        if (!/class="author/.test(am[0])) continue;
        const hm = am[0].match(/href="\/([^"]+)"/);
        if (!hm) continue;
        reviewer = hm[1].startsWith('apps/') ? hm[1].slice('apps/'.length) : hm[1];
        break;
      }
      if (reviewer) reviewEngagements.push({ reviewer, reviewId: anchor.id, pos: anchor.pos });
    }

    return { reviewPosById, comments, commitPosBySha, reviewEngagements };
  }

  function assignedReviewerFor(authorLogin) {
    // The standing cross-review convention, keyed by PR author
    // (logins compare case-insensitively): Echo's PRs are reviewed by
    // Duet and Duet's by Echo. Bryant's own PRs have no assigned
    // reviewer — his review is his local Claude Code + Copilot pass —
    // so they are flagged selfReview and the whose-move states render
    // in their Bryant-local forms. Any other author (or none) has no
    // assigned reviewer: the reviewer side falls back to any
    // non-author participant.
    if (!authorLogin) return null;

    switch (authorLogin.toLowerCase()) {
      case 'echo-3st':
        return { login: 'claude-duet-3st', label: 'Duet', selfReview: false };
      case 'claude-duet-3st':
        return { login: 'echo-3st', label: 'Echo', selfReview: false };
      case 'bxthings':
        return { login: null, label: null, selfReview: true };
      default:
        return null;
    }
  }

  function deriveWhoseMove(input) {
    // The whose-move state machine (fixed in the features 6-9 plan).
    // Inputs: { author, assigned, summary, reviews, signals, headSha }
    // — author from extractPrAuthor, assigned from
    // assignedReviewerFor, summary/reviews the standing-verdict
    // machinery's output, signals from indexTimelineSignals.
    // Positions are stripped-text offsets; larger = later. Returns
    // { state, label, basis } or null when no move can be attributed.
    // Precedence, first match wins:
    //   1. current CHANGES_REQUESTED standing -> AUTHOR (blocking
    //      feedback at the head is the author's to answer);
    //   2. current APPROVED standing -> BRYANT (the next act is the
    //      merge decision, which is always Bryant's);
    //   3. a standing verdict that is not current -> REVIEWER (code
    //      landed after the verdict, so a re-review is owed);
    //   4. no standing verdict: last-speaker logic over the timeline
    //      signals (reviewer spoke last -> AUTHOR; author acted last
    //      -> REVIEWER; engaged but order unknown or tied ->
    //      DISCUSSION; reviewer never engaged -> REVIEWER, the first
    //      review is owed). With no summary and no known author,
    //      rules 1-3 were the only attributable cases: return null.
    if (!input) return null;
    const { author, assigned, summary, reviews, signals, headSha } = input;
    const selfReview = !!(assigned && assigned.selfReview);

    const labelFor = (state) => {
      if (state === 'AUTHOR') return selfReview ? '🛠 Bryant · respond' : "🛠 author's move";
      if (state === 'REVIEWER') {
        if (selfReview) return '⏳ Bryant · local review';
        return assigned && assigned.label ? `⏳ ${assigned.label}` : '⏳ review';
      }
      if (state === 'BRYANT') return selfReview ? '👀 Bryant · decide' : '👀 Bryant';
      return '💬 in discussion';
    };
    const result = (state, basis) => ({ state, label: labelFor(state), basis });

    if (summary && summary.state === 'CHANGES_REQUESTED' && summary.current) {
      return result('AUTHOR', 'changes requested at the current head');
    }
    if (summary && summary.state === 'APPROVED' && summary.current) {
      return result('BRYANT', 'approved at the current head');
    }
    if (summary) {
      return result('REVIEWER', 'verdict predates the current head');
    }

    if (!author) return null;

    // Reviewer side: the assigned reviewer when there is one;
    // otherwise (no assignment, or Bryant's self-review) any
    // non-author participant.
    const authorKey = author.toLowerCase();
    const assignedKey = assigned && assigned.login ? assigned.login.toLowerCase() : null;
    const isReviewerSide = (login) => {
      if (!login) return false;
      const key = String(login).toLowerCase();
      if (assignedKey) return key === assignedKey;
      return key !== authorKey;
    };
    const posOf = (mapLike, key) => {
      if (!mapLike || key == null) return undefined;
      return typeof mapLike.get === 'function' ? mapLike.get(key) : mapLike[key];
    };

    let reviewerEngaged = false;
    let reviewerLastPos = -1;
    for (const review of reviews || []) {
      if (!review || !review.reviewer || review.state === 'DISMISSED') continue;
      if (!isReviewerSide(review.reviewer)) continue;
      reviewerEngaged = true;
      if (review.reviewId != null) {
        const pos = posOf(signals && signals.reviewPosById, review.reviewId);
        if (typeof pos === 'number' && pos > reviewerLastPos) reviewerLastPos = pos;
      }
    }

    // Comment-only reviews (and any review extractReviews could
    // not parse into a verdict) still count as reviewer engagement
    // at their timeline position, via the reviewEngagements that
    // indexTimelineSignals reads from each review block's author
    // anchor (fix for review 5090473700).
    for (const engagement of (signals && signals.reviewEngagements) || []) {
      if (!engagement || !engagement.reviewer || typeof engagement.pos !== 'number') continue;
      if (!isReviewerSide(engagement.reviewer)) continue;
      reviewerEngaged = true;
      if (engagement.pos > reviewerLastPos) reviewerLastPos = engagement.pos;
    }

    let authorLastPos = -1;
    if (headSha) {
      const headPos = posOf(signals && signals.commitPosBySha, headSha);
      if (typeof headPos === 'number') authorLastPos = headPos;
    }

    for (const comment of (signals && signals.comments) || []) {
      if (!comment || !comment.commenter || typeof comment.pos !== 'number') continue;
      if (isReviewerSide(comment.commenter) && comment.pos > reviewerLastPos) {
        reviewerEngaged = true;
        reviewerLastPos = comment.pos;
      }
      if (comment.commenter.toLowerCase() === authorKey && comment.pos > authorLastPos) {
        authorLastPos = comment.pos;
      }
    }

    const positionsKnown = authorLastPos >= 0 && reviewerLastPos >= 0;

    if (reviewerEngaged && positionsKnown && reviewerLastPos > authorLastPos) {
      return result('AUTHOR', 'reviewer spoke last');
    }
    if (reviewerEngaged && positionsKnown && authorLastPos > reviewerLastPos) {
      return result('REVIEWER', 'author acted last');
    }
    if (reviewerEngaged) {
      return result('DISCUSSION', 'both sides have spoken; order unclear');
    }
    if (assigned) {
      return result('REVIEWER', 'awaiting first review');
    }
    return null;
  }

  const REVIEWDATA_FETCHED_AT = new Map();
  const REVIEWDATA_IN_FLIGHT = new Set();

  async function getPrReviewData(pr, headSha) {
    // Everything the whose-move badge needs from the conversation
    // page — author, reviews, standing-verdict summary, and timeline
    // signals — parsed once and cached under a CACHE promise with
    // the same freshness pattern as getPrVerdict: shared while in
    // flight, trusted only for MIN_RUN_INTERVAL_MS, then re-derived.
    // Review data changes when a review or comment ARRIVES, with the
    // head unchanged, so that freshness window — not any rerun
    // throttle — is what bounds the cache; a re-run after the window
    // reads the refreshed CONVO_HTML stash or refetches. Source HTML:
    // the conversation page the verdict pass already fetched and
    // stashed in CONVO_HTML under this PR and head, when present —
    // in the normal pass order (verdicts run before whose-move) this
    // adds ZERO fetches. Only when the verdict pass did not stash
    // the page (it found no verdict to fetch for, or this pass runs
    // without it) does this fetch the page itself, and it then
    // stashes the HTML under the same key for any later reader.
    // (Foundation adaptation: the foundation has no verdict pass
    // and no CONVO_HTML stash, so there the typeof guards below
    // make this fetch the page itself; the stash is used only
    // when the verdict slice is present in scope.)
    const cacheKey = `${pr.key}#reviewdata#${headSha || 'nohead'}`;
    const fetchedAt = REVIEWDATA_FETCHED_AT.get(cacheKey) || 0;
    const fresh = Date.now() - fetchedAt < MIN_RUN_INTERVAL_MS;

    if (CACHE.has(cacheKey) && (REVIEWDATA_IN_FLIGHT.has(cacheKey) || fresh)) {
      log('getPrReviewData cache hit', cacheKey);
      return CACHE.get(cacheKey);
    }
    CACHE.delete(cacheKey);
    REVIEWDATA_IN_FLIGHT.add(cacheKey);

    const promise = (async () => {
      const stashKey = `${pr.key}#${headSha || 'nohead'}`;
      let html;
      if (typeof CONVO_HTML !== 'undefined' && CONVO_HTML.has(stashKey)) {
        html = CONVO_HTML.get(stashKey);
      } else {
        html = await sessionFetchText(`${pr.basePath}`);
        if (typeof CONVO_HTML !== 'undefined') CONVO_HTML.set(stashKey, html);
      }

      // extractReviews / summarizeVerdicts are the verdict slice's
      // machinery (PR #3), not part of this slice: when that slice
      // has landed ahead of this one in stack order they are in
      // scope and the summary drives rules 1-3 above; on the
      // foundation alone they are absent, the summary is null, and
      // deriveWhoseMove's last-speaker rules still derive the move
      // from the timeline signals (including comment-only reviews).
      const reviews = typeof extractReviews === 'function' ? extractReviews(html) : [];
      return {
        author: extractPrAuthor(html),
        reviews,
        summary: typeof summarizeVerdicts === 'function' ? summarizeVerdicts(reviews, headSha) : null,
        signals: indexTimelineSignals(html)
      };
    })();

    CACHE.set(cacheKey, promise);

    try {
      const result = await promise;
      // Only stamp freshness for the promise this call created:
      // a superseding call may already have replaced the cache
      // entry with a newer fetch (see the finally guard below).
      if (CACHE.get(cacheKey) === promise) {
        REVIEWDATA_FETCHED_AT.set(cacheKey, Date.now());
      }
      log('getPrReviewData resolved', cacheKey, result);
      return result;
    } catch (err) {
      // Identity guard: this promise may have been superseded by
      // a newer call while it was in flight (the entry expired,
      // the newer call deleted this entry and started its own
      // fetch). Deleting unconditionally here would remove the
      // newer call's cache entry and in-flight marker, letting a
      // third call start a duplicate fetch. Only clean up when
      // the cache still holds THIS promise.
      if (CACHE.get(cacheKey) === promise) {
        CACHE.delete(cacheKey);
        REVIEWDATA_FETCHED_AT.delete(cacheKey);
      }
      throw err;
    } finally {
      if (CACHE.get(cacheKey) === promise || !CACHE.has(cacheKey)) {
        REVIEWDATA_IN_FLIGHT.delete(cacheKey);
      }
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

      // Render the stack badges first; own counts then fill in per row as
      // each compare fetch resolves, so one slow compare cannot hold up
      // the rest of the stack decoration.
      for (const item of items) {
        const stackInfo = stacks.get(item.pr.key);
        if (stackInfo && item.counts) {
          item.stackInfo = stackInfo;
          item.ownCounts = null;
          renderStatsIntoRow(item, item.counts, stackInfo, null);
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
            item.stackInfo = stackInfo;
            item.ownCounts = own;
            renderStatsIntoRow(item, item.counts, stackInfo, own);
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

  async function renderMoveInfo(items) {
    // Pass over the list rows: derive whose move each PR is
    // waiting on and badge it. Runs after the stack pass, so the
    // stored stack and own-count data is available, and re-renders
    // from it instead of dropping those decorations (the move
    // badge itself rides renderStatsIntoRow's item default). In
    // the full stack, getPrReviewData reuses the conversation HTML
    // the verdict pass stashed and this pass adds no fetches of
    // its own; on the foundation alone it fetches the page itself.
    // A null derivation — the move cannot be attributed — leaves
    // the row untouched.
    try {
      await runWithConcurrency(
        items,
        async (item) => {
          if (!item.counts) return;

          try {
            const info = await getPrCommitInfo(item.pr);
            if (!info || !info.headSha) return;

            const data = await getPrReviewData(item.pr, info.headSha);
            if (!data) return;

            const moveInfo = deriveWhoseMove({
              author: data.author,
              assigned: assignedReviewerFor(data.author),
              summary: data.summary,
              reviews: data.reviews,
              signals: data.signals,
              headSha: info.headSha
            });
            if (!moveInfo) return;

            item.moveInfo = moveInfo;
            renderStatsIntoRow(item, item.counts, item.stackInfo, item.ownCounts, moveInfo);
          } catch (err) {
            log('renderMoveInfo: whose-move derivation failed', item.pr.key, err);
          }
        },
        MAX_CONCURRENT
      );
    } catch (err) {
      log('renderMoveInfo failed', err);
    }
  }

  function findFilesTab(pr) {
    // After a client-side navigation the page being left can still be on
    // screen, so only accept a tab that links into the current PR. GitHub
    // owner and repo names are case-insensitive, and the URL may not use
    // the canonical case the tab links do.
    const prefix = `${pr.basePath}/`.toLowerCase();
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
      for (const el of document.querySelectorAll(selector)) {
        const href = el.closest('a[href]')?.getAttribute('href');
        if (!href) continue;

        let pathname;
        try {
          pathname = new URL(href, location.origin).pathname;
        } catch {
          continue;
        }

        if (pathname.toLowerCase().startsWith(prefix)) return el;
      }
    }

    return null;
  }

  async function waitForFilesTab(pr, isStillCurrent, timeoutMs = 10_000, intervalMs = 250) {
    // GitHub's Turbo navigation changes the URL when the visit starts,
    // before the new page renders, so the tab can appear only later.
    // Stop early once the user has moved on to another page.
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      if (!isStillCurrent()) return null;
      const tab = findFilesTab(pr);
      if (tab) return tab;
      if (Date.now() >= deadline) return null;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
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

  function refreshFilesTab(pr, counts) {
    // GitHub can swap in a fresh Files tab after the counts were written,
    // for example when Turbo replaces a page that was still on screen.
    // Write the counts again into a tab that does not carry them yet.
    const tab = findFilesTab(pr);
    if (!tab || tab.hasAttribute('data-ghprcount')) return false;
    updateFilesTab(tab, counts);
    return true;
  }

  function reapplyFilesTabCounts() {
    if (!isIndividualPrPage()) return;
    const pr = parsePrFromPath(location.pathname);
    const counts = pr && RESOLVED_COUNTS.get(pr.key);
    if (counts) refreshFilesTab(pr, counts);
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
      const isStillCurrent = () => parsePrFromPath(location.pathname)?.key === pr.key;
      const tab = await waitForFilesTab(pr, isStillCurrent);

      if (!isStillCurrent()) {
        log('renderIndividualPrPage: navigated away before render', pr.key);
        return;
      }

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

  function renderStatsIntoRow(item, counts, stackInfo, ownCounts, moveInfo = item.moveInfo) {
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

    if (moveInfo) {
      html += `
      <span>•</span>
      <span class="ghprcount-move-badge" title="Whose move (derived, approximate): ${moveInfo.basis}">${moveInfo.label}</span>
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
      warn('renderPullListPage: no PR rows found');
      setBadge('no PR rows found', true);
      return;
    }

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

    // The whose-move pass runs last: it reuses the stored stack
    // and own-count data, and (in the full stack) the conversation
    // HTML the verdict pass stashed.
    await renderMoveInfo(items);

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
      await renderIndividualPrPage();
      return;
    }

    if (isPullListPage()) {
      await renderPullListPage();
      return;
    }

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

  let reapplyQueued = false;

  const observer = new MutationObserver(() => {
    handlePotentialNavigation('mutation');

    if (!reapplyQueued) {
      reapplyQueued = true;
      setTimeout(() => {
        reapplyQueued = false;
        reapplyFilesTabCounts();
      }, 100);
    }
  });

  observer.observe(document.documentElement, {
    childList: true,
    subtree: true
  });

  scheduleRender('initial boot', { force: true, delayMs: 800 });
})();
