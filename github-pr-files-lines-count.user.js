// ==UserScript==
// @name         GitHub PR Files/Lines Count
// @namespace    https://github.com/3rd-street-tech/
// @version      0.10.0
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

  function renderStatsIntoRow(item, counts, stackInfo, ownCounts) {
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
    // Indices into items, ordered for the rush sort.
    //
    // Stack-aware (review 5089939321): rows that belong to one stack
    // chain (item.stackInfo, set by renderStackInfo from buildStacks;
    // parentKey links a row to its stack parent's pr.key) stay
    // together, ordered by stack position, and the chain is placed by
    // its smallest non-null rush line count. A waiting PR therefore
    // cannot float above the parent it lands after, however small its
    // own diff is. Unstacked rows and next-to-land rows (position 1,
    // or no parent on this page) are singletons. Chains whose counts
    // all failed sort last, like countless singletons.
    //
    // Within those rules: ascending lines, nulls last, original
    // position as the tiebreak throughout (stable; equal-sized PRs
    // keep GitHub's order). Restoring is the identity ordering: the
    // caller re-inserts rows in their recorded original order.
    const indexByKey = new Map();
    items.forEach((item, index) => {
      if (item.pr && item.pr.key) indexByKey.set(item.pr.key, index);
    });
    const rootOf = (index) => {
      // Follow stackInfo.parentKey links to the chain's on-page root;
      // a missing parent or a cycle ends the walk at the last row seen.
      let current = index;
      const seen = new Set([index]);
      for (;;) {
        const info = items[current].stackInfo;
        const parentKey = info && info.parentKey;
        if (!parentKey || !indexByKey.has(parentKey)) return current;
        const parent = indexByKey.get(parentKey);
        if (seen.has(parent)) return current;
        seen.add(parent);
        current = parent;
      }
    };
    const groups = new Map();
    items.forEach((item, index) => {
      const root = rootOf(index);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(index);
    });
    const decorated = [...groups.values()].map((members) => {
      const sortedMembers = [...members].sort((a, b) => {
        const pa = (items[a].stackInfo && items[a].stackInfo.position) || 0;
        const pb = (items[b].stackInfo && items[b].stackInfo.position) || 0;
        if (pa !== pb) return pa - pb;
        return a - b;
      });
      const lines = members
        .map((i) => rushSortLines(items[i]))
        .filter((n) => n !== null);
      return {
        members: sortedMembers,
        lines: lines.length ? Math.min(...lines) : null,
        first: Math.min(...members)
      };
    });
    decorated.sort((a, b) => {
      if (a.lines === null && b.lines === null) return a.first - b.first;
      if (a.lines === null) return 1;
      if (b.lines === null) return -1;
      if (a.lines !== b.lines) return a.lines - b.lines;
      return a.first - b.first;
    });
    return decorated.flatMap((g) => g.members);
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

  function rushParentIsFlex(parent) {
    // style.order only takes effect when the rows' parent is a flex
    // or grid container. That is checked per parent at apply time —
    // from the element's own inline/computed display where available —
    // because no fixture or code in this repo establishes that
    // GitHub's list parent is one; see applyRushSort.
    try {
      if (typeof getComputedStyle === 'function') {
        const display = getComputedStyle(parent).display;
        return display === 'flex' || display === 'inline-flex' ||
          display === 'grid' || display === 'inline-grid';
      }
    } catch (err) {
      // Fall through to the node-moving path.
    }
    return parent.style && (parent.style.display === 'flex' ||
      parent.style.display === 'grid');
  }

  function applyRushSort(items) {
    // Reorder rows within each shared parent only (GitHub's grouped
    // list layouts keep related rows under one parent; reordering
    // across parents would corrupt the grouping).
    //
    // Finding 5089939300 (React / node moves): moving GitHub's row
    // nodes can fight a framework re-render. Two defences, honestly
    // scoped — neither is live-verified against GitHub's list page:
    // (1) when the parent is a flex/grid container, do not move any
    // node at all: set style.order on the rows (and clear it on
    // restore). (2) Otherwise move the EXISTING nodes (never clones,
    // so listeners and framework state attached to the elements are
    // preserved), and rely on the render pipeline re-applying the
    // sort after every re-render (renderPullListPage) and on
    // recordOriginalOrder never canonizing the sorted order, so a
    // re-render that resets or replaces rows degrades to GitHub's
    // order rather than a corrupted one.
    //
    // Finding 5089939300 (footer/non-row children): the node-moving
    // path inserts the sorted rows before the node that followed the
    // group's last row in the CURRENT order (its anchor), instead of
    // appending them to the end of the parent, so a group footer or
    // other non-row sibling stays after the group's rows. On the
    // style.order path no nodes move, but every child still needs
    // an explicit order (see the flex branch in applyRushSort),
    // or a non-row child defaults to order 0 and renders mid-list.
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
      const order = orderForRushSort(group);
      if (rushParentIsFlex(parent)) {
        // Assign order to EVERY child of the parent, not just the
        // rows: a child left without an order defaults to 0 and
        // would render tied with the first sorted row, so a group
        // footer (or any non-row sibling) could land mid-list.
        // Build the merged sequence — the sorted rows flowing
        // through the row slots of the current child order, every
        // non-row child keeping its slot — and order each child
        // by its position in it.
        const rowSet = new Set(group.map((g) => g.row));
        const sortedRows = order.map((idx) => group[idx].row);
        const siblings = parent.children ? [...parent.children] : [];
        const merged = siblings.map((child) =>
          rowSet.has(child) ? sortedRows.shift() : child);
        for (const row of sortedRows) merged.push(row);
        merged.forEach((child, position) => {
          if (child.style) child.style.order = String(position);
        });
        continue;
      }
      const rowSet = new Set(group.map((g) => g.row));
      const siblings = parent.children ? [...parent.children] : [];
      const lastPos = Math.max(...group.map((g) => siblings.indexOf(g.row)));
      const anchor = siblings.slice(lastPos + 1)
        .find((node) => !rowSet.has(node)) || null;
      for (const idx of order) {
        const row = group[idx].row;
        if (anchor) parent.insertBefore(row, anchor);
        else parent.appendChild(row);
      }
    }
  }

  function restoreRushOrder() {
    for (const [parent, rows] of rushOriginalOrder) {
      // Clear any style.order the flex path set — on the recorded
      // rows and on every other child of the parent, since the flex
      // path orders non-row children too.
      for (const row of rows) {
        if (row.style) row.style.order = '';
      }
      if (parent.children) {
        for (const child of parent.children) {
          if (child.style) child.style.order = '';
        }
      }
      if (rushParentIsFlex(parent)) continue;
      const rowSet = new Set(rows);
      const siblings = parent.children ? [...parent.children] : [];
      const present = rows.filter((row) => row.parentElement === parent);
      const lastPos = present.length
        ? Math.max(...present.map((row) => siblings.indexOf(row))) : -1;
      const anchor = siblings.slice(lastPos + 1)
        .find((node) => !rowSet.has(node)) || null;
      for (const row of rows) {
        if (row.parentElement !== parent) continue;
        if (anchor) parent.insertBefore(row, anchor);
        else parent.appendChild(row);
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
    // Restore any applied sort BEFORE discarding its recording:
    // teardown paths (no-rows, individual-PR, unhandled page) can
    // run while the list rows are still in the DOM, and clearing
    // the recording first would strand their style.order values
    // with nothing left able to restore GitHub's order.
    restoreRushOrder();
    rushSortOn = false;
    rushItems = [];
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

    // The rush toggle comes last: it reorders rows, so it is offered
    // only once every decoration pass has finished (stack info in
    // particular, since the sort is stack-aware). An active sort is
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
