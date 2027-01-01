// ==UserScript==
// @name         GitHub PR Files/Lines Count
// @namespace    https://github.com/3rd-street-tech/
// @version      0.13.0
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

    .ghprcount-hot-badge {
      color: var(--fgColor-attention, #9a6700);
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

  function escapeHtml(value) {
    // Paths are repository-controlled data interpolated into
    // innerHTML (see renderStatsIntoRow): escaping &, <, > and "
    // keeps a crafted path from breaking out of the badge text or
    // its title attribute. PR numbers need no escaping — they are
    // parser-produced digits, not repository-controlled strings.
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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

  function extractFilePaths(html) {
    // The full set of files a PR touches, from its /files page HTML.
    // The rendered diff entries expose only some paths (the rest are
    // virtualized): data-path / data-file-path attributes cover the
    // rendered entries, and the file tree's data-hydro-click-payload
    // attributes carry &quot;path&quot;:&quot;...&quot; for every
    // file — on the captured react/react#33993 fixture the union is
    // exactly the API's changed_files count (23), while the rendered
    // entries alone expose only 10. Returns the de-duplicated union,
    // sorted lexicographically, with empty values and template
    // entries (containing '{{' or '}}', e.g. data-path="{{ path }}")
    // dropped. A page whose tree payload failed to load yields a
    // partial set — sharing computed from it is understated, never
    // invented.
    if (!html) return [];

    const paths = new Set();
    const add = (raw) => {
      if (raw == null) return;
      // Decode the standard entities for captures from ALL sources,
      // so a path with & or ' in its name is captured whole and the
      // same file cannot split into two strings across sources.
      // &amp; is decoded LAST, so an encoded '&amp;lt;' stays the
      // literal text '&lt;' rather than collapsing to '<'.
      const path = String(raw)
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&');
      if (!path) return;
      if (path.includes('{{') || path.includes('}}')) return;
      paths.add(path);
    };

    let m;
    const dataPathRe = /data-path="([^"]*)"/g;
    while ((m = dataPathRe.exec(html)) !== null) add(m[1]);

    const dataFilePathRe = /data-file-path="([^"]*)"/g;
    while ((m = dataFilePathRe.exec(html)) !== null) add(m[1]);

    // Hydro paths are extracted ONLY from data-hydro-click-payload
    // attribute values: this scopes the source to file-tree payloads
    // (a hydro-shaped occurrence elsewhere on the page is not a file
    // path), and matching within the attribute value lets the
    // capture span entity-encoded characters in the path.
    const hydroAttrRe = /data-hydro-click-payload="([^"]*)"/g;
    while ((m = hydroAttrRe.exec(html)) !== null) {
      const payload = m[1];
      const hydroRe = /&quot;path&quot;:&quot;(.*?)&quot;/g;
      let hm;
      while ((hm = hydroRe.exec(payload)) !== null) add(hm[1]);
    }

    return [...paths].sort();
  }

  // Lockfiles and dependency manifests' generated companions: shared
  // touches on these are coordination noise, not contention, so they
  // never make a file hot. Matched by basename, anywhere in the tree.
  const HOT_FILE_IGNORE_BASENAMES = [
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'Gemfile.lock',
    'composer.lock',
    'poetry.lock',
    'Pipfile.lock',
    'go.sum'
  ];

  function computeHotFiles(entries) {
    // entries: [{ key, number, filePaths }], where key is
    // "owner/repo#number". A path is hot for a PR when at least one
    // OTHER listed PR touches it (ignored basenames never count).
    // Same-stack PRs are excluded from each other's others (see
    // peersOf below). Returns a Map of key -> { path, others, total, shared } for
    // only the PRs that have a hot path: path/others/total describe
    // the PR's hottest path (most other PRs; tiebreak by most total
    // PRs touching it, then lexicographically smallest path, so the
    // choice is deterministic), and shared lists every hot path of
    // that PR as { path, others }, sorted by others-count descending
    // then path. others are the other PR numbers, ascending.
    //
    // Hot files only make sense within a single repository: the
    // /pulls list page spans repositories, so sharing is computed
    // only within the group of entries whose key shares the same
    // repo portion (everything before the last '#'). PR identity is
    // the full key — two PRs in different repos that happen to share
    // a number are different PRs — and numbers are used only for
    // display within the same repo.
    const ignored = new Set(HOT_FILE_IGNORE_BASENAMES);
    const basenameOf = (path) => String(path).split('/').pop();
    const repoOf = (key) => {
      const k = String(key == null ? '' : key);
      const idx = k.lastIndexOf('#');
      return idx >= 0 ? k.slice(0, idx) : k;
    };

    const byAscending = (a, b) => {
      const na = Number(a);
      const nb = Number(b);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
    };

    // Stack exclusion (Duet 5090473969, accepted): PRs in one stack
    // always share files — a stacked PR literally contains its
    // ancestors' changes — so a same-stack PR is never contention.
    // Entries may carry stackId (same non-null value = same stack,
    // assigned by renderHotFileInfo from the stack pass's parentKey
    // chain) and/or stackPeers (explicit same-stack keys); either
    // form excludes those keys from a PR's others.
    const peersOf = (entry) => {
      const peers = new Set(Array.isArray(entry.stackPeers) ? entry.stackPeers : []);
      if (entry.stackId != null) {
        for (const other of entries || []) {
          if (other && other.key !== entry.key && other.stackId != null && other.stackId === entry.stackId) {
            peers.add(other.key);
          }
        }
      }
      return peers;
    };

    // Group entries by repo portion of the key; sharing never
    // crosses a repo boundary.
    const groups = new Map();
    for (const entry of entries || []) {
      if (!entry || !Array.isArray(entry.filePaths)) continue;
      const repo = repoOf(entry.key);
      if (!groups.has(repo)) groups.set(repo, []);
      groups.get(repo).push(entry);
    }

    const result = new Map();
    for (const group of groups.values()) {
      // Within one repo, index paths by the PR keys touching them.
      const keysByPath = new Map();
      const numberByKey = new Map();
      for (const entry of group) {
        numberByKey.set(entry.key, entry.number);
        for (const path of new Set(entry.filePaths)) {
          if (!path || ignored.has(basenameOf(path))) continue;
          if (!keysByPath.has(path)) keysByPath.set(path, new Set());
          keysByPath.get(path).add(entry.key);
        }
      }

      for (const entry of group) {
        const shared = [];
        for (const path of new Set(entry.filePaths)) {
          if (!path || ignored.has(basenameOf(path))) continue;
          const keys = keysByPath.get(path);
          if (!keys) continue;
          const peers = peersOf(entry);
          const others = [...keys]
            .filter((k) => k !== entry.key && !peers.has(k))
            .map((k) => numberByKey.get(k))
            .sort(byAscending);
          if (!others.length) continue;
          shared.push({ path, others, total: keys.size });
        }
        if (!shared.length) continue;

        shared.sort((a, b) =>
          (b.others.length - a.others.length) ||
          (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        const hottest = [...shared].sort((a, b) =>
          (b.others.length - a.others.length) ||
          (b.total - a.total) ||
          (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))[0];

        result.set(entry.key, {
          path: hottest.path,
          others: hottest.others,
          total: hottest.total,
          shared: shared.map((s) => ({ path: s.path, others: s.others }))
        });
      }
    }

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
        changedLines: (counts.additions ?? 0) + (counts.deletions ?? 0),
        filePaths: extractFilePaths(html)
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
        if (stackInfo) item.stackInfo = stackInfo;
        if (stackInfo && item.counts) {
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

  function renderStatsIntoRow(item, counts, stackInfo, ownCounts, hotFile = item.hotFile) {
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

    if (hotFile) {
      const others = Array.isArray(hotFile.others) ? hotFile.others : [];
      let badge = `🔥 ${escapeHtml(hotFile.path)} · also #${others.slice(0, 3).join(', #')}`;
      if (others.length > 3) badge += ` +${others.length - 3} more`;
      const shared = Array.isArray(hotFile.shared) && hotFile.shared.length
        ? hotFile.shared
        : [{ path: hotFile.path, others }];
      const title = 'Also touched by other open PRs on this page — ' +
        shared.map((s) => `${escapeHtml(s.path)}: #${(s.others || []).join(', #')}`).join('; ');

      html += `
      <span>•</span>
      <span class="ghprcount-hot-badge" title="${title}">${badge}</span>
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

  function renderHotFileInfo(items) {
    // Last decoration pass over the list rows: flag files that other
    // open PRs on this page also touch. No fetches — the file paths
    // rode along in each PR's counts result (counts.filePaths,
    // extracted from the /files page the counts pass already
    // fetched). The foundation has no whose-move/verdict/rush passes,
    // so this runs directly after the stack pass in
    // renderPullListPage; its re-render carries the earlier
    // decorations because the stack pass stored item.stackInfo /
    // item.ownCounts and the hot-file badge itself rides
    // renderStatsIntoRow's trailing item default.
    try {
      // Chain membership from the stack pass: stackInfo.parentKey
      // links each stacked PR to its parent, so union the linked
      // items and label each component with its union-find root key
      // as the stackId computeHotFiles uses for the same-stack
      // exclusion (only equality of the label matters, not its value).
      const byKey = new Map(items.map((item) => [item.pr.key, item]));
      const rootOf = new Map();
      const find = (k) => {
        let r = k;
        while (rootOf.get(r) !== r) r = rootOf.get(r);
        return r;
      };
      for (const item of items) {
        if (item.stackInfo) rootOf.set(item.pr.key, item.pr.key);
      }
      for (const item of items) {
        const parentKey = item.stackInfo && item.stackInfo.parentKey;
        if (parentKey && byKey.has(parentKey) && rootOf.has(parentKey)) {
          rootOf.set(find(parentKey), find(item.pr.key));
        }
      }
      const stackIdByKey = new Map();
      for (const item of items) {
        if (rootOf.has(item.pr.key)) stackIdByKey.set(item.pr.key, find(item.pr.key));
      }

      const entries = items
        .filter((item) => item.counts && item.counts.filePaths)
        .map((item) => ({
          key: item.pr.key,
          number: item.pr.number,
          filePaths: item.counts.filePaths,
          stackId: stackIdByKey.has(item.pr.key) ? stackIdByKey.get(item.pr.key) : null
        }));

      const hotFiles = computeHotFiles(entries);

      for (const item of items) {
        // Per-row isolation, like every other pass: one row's render
        // failure must not suppress later rows' badges.
        try {
          const hotFile = hotFiles.get(item.pr.key);
          if (!hotFile) continue;

          item.hotFile = hotFile;
          renderStatsIntoRow(item, item.counts, item.stackInfo, item.ownCounts);
        } catch (err) {
          log('renderHotFileInfo: row render failed', item.pr && item.pr.key, err);
        }
      }
    } catch (err) {
      log('renderHotFileInfo failed', err);
    }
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

    // The hot-file pass runs last: it must run after every row's
    // counts are known and after the stack pass has stored each
    // item's stackInfo (the same-stack exclusion needs the chain
    // membership), and its re-render carries all earlier decorations.
    renderHotFileInfo(items);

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
