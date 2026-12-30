// Hot-file warnings: extractFilePaths, escapeHtml, the ignore list,
// and computeHotFiles — including the same-stack exclusion pinning
// Duet's review comment 5090473969 on PR #7 (direction accepted in
// issue comment 8198255050): PRs in one stack always share files, so
// same-stack PRs must never make each other's files hot.
const { loadFunctions, extractFunction, readScript, readFixture } = require('./extract-functions');

const src = readScript();
// computeHotFiles reads the top-level HOT_FILE_IGNORE_BASENAMES const,
// which loadFunctions (function declarations only) cannot slice; pull
// the const in explicitly, in source order, and evaluate together.
const constStart = src.indexOf('const HOT_FILE_IGNORE_BASENAMES');
const constEnd = src.indexOf('];', constStart) + 2;
const hotCode = [
  extractFunction(src, 'escapeHtml'),
  src.slice(constStart, constEnd),
  extractFunction(src, 'extractFilePaths'),
  extractFunction(src, 'computeHotFiles'),
  'return { escapeHtml, HOT_FILE_IGNORE_BASENAMES, extractFilePaths, computeHotFiles };'
].join('\n');
const { escapeHtml, HOT_FILE_IGNORE_BASENAMES, extractFilePaths, computeHotFiles } =
  new Function(hotCode).call({});

const E = (key, number, filePaths, extra) => Object.assign({ key, number, filePaths }, extra);
const asObject = (map) => Object.fromEntries(map);

describe('HOT_FILE_IGNORE_BASENAMES', () => {
  it('is the nine lockfile basenames, in order', () => {
    expect(HOT_FILE_IGNORE_BASENAMES).toEqual([
      'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock',
      'Gemfile.lock', 'composer.lock', 'poetry.lock', 'Pipfile.lock', 'go.sum'
    ]);
  });
});

describe('extractFilePaths', () => {
  it('yields exactly 23 paths on the captured react files fixture', () => {
    const paths = extractFilePaths(readFixture('react-pr33993-files.html'));
    expect(paths).toHaveLength(23);
    expect(paths).toContain('compiler/packages/babel-plugin-react-compiler/src/HIR/PrintHIR.ts');
    expect(paths.some((p) => p.includes('__tests__'))).toBe(true);
    expect(paths.some((p) => p.includes('{{'))).toBe(false);
    expect(paths).toEqual([...paths].sort());
    expect(new Set(paths).size).toBe(paths.length);
  });

  it('empty and null input yield []', () => {
    expect(extractFilePaths('')).toEqual([]);
    expect(extractFilePaths(null)).toEqual([]);
  });

  it('unions all three sources, de-duplicated, templates and empties dropped, &amp; decoded', () => {
    const html = [
      '<div data-path="src/a.ts"></div>',
      '<div data-path=""></div>',
      '<div data-path="{{ path }}"></div>',
      '<div data-file-path="src/b.ts"></div>',
      '<div data-file-path="src/a.ts"></div>',
      '<div data-hydro-click-payload="{&quot;path&quot;:&quot;src/c&amp;d.ts&quot;}"></div>'
    ].join('\n');
    expect(extractFilePaths(html)).toEqual(['src/a.ts', 'src/b.ts', 'src/c&d.ts']);
  });

  it('extracts a hydro payload path containing &amp; whole', () => {
    const html = '<div data-hydro-click-payload="{&quot;path&quot;:&quot;src/a&amp;b.ts&quot;}"></div>';
    expect(extractFilePaths(html)).toEqual(['src/a&b.ts']);
  });

  it('decodes &#39; in a data-path value to a plain apostrophe', () => {
    expect(extractFilePaths('<div data-path="src/it&#39;s.ts"></div>')).toEqual(["src/it's.ts"]);
  });

  it('does not extract a hydro-shaped occurrence outside a data-hydro-click-payload attribute', () => {
    const html = '<div data-other="&quot;path&quot;:&quot;src/nope.ts&quot;"></div>';
    expect(extractFilePaths(html)).toEqual([]);
  });
});

describe('escapeHtml', () => {
  it('escapes &, <, > and "', () => {
    expect(escapeHtml('a&<b>"c')).toBe('a&amp;&lt;b&gt;&quot;c');
  });
  it('leaves ordinary paths untouched', () => {
    expect(escapeHtml('src/plain-file.ts')).toBe('src/plain-file.ts');
  });
});

describe('computeHotFiles', () => {
  it('two-way share flags both PRs, each naming the other', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['docs/backlog.md', 'src/only-1.ts']),
      E('o/r#2', 2, ['docs/backlog.md'])
    ]);
    expect(hot.get('o/r#1')).toMatchObject({ path: 'docs/backlog.md', others: [2], total: 2 });
    expect(hot.get('o/r#2')).toMatchObject({ path: 'docs/backlog.md', others: [1], total: 2 });
  });

  it('three-way share lists both other numbers ascending', () => {
    const hot = computeHotFiles([
      E('o/r#3', 3, ['src/x.ts']), E('o/r#1', 1, ['src/x.ts']), E('o/r#2', 2, ['src/x.ts'])
    ]);
    expect(hot.get('o/r#1').others).toEqual([2, 3]);
    expect(hot.get('o/r#1').total).toBe(3);
  });

  it('a lockfile at a nested path shared by three PRs flags nobody', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['a/b/package-lock.json']),
      E('o/r#2', 2, ['a/b/package-lock.json']),
      E('o/r#3', 3, ['a/b/package-lock.json'])
    ]);
    expect(hot.size).toBe(0);
  });

  it('a PR with all-unique files is absent from the Map', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/unique.ts']), E('o/r#2', 2, ['src/other.ts'])
    ]);
    expect(hot.size).toBe(0);
  });

  it('picks the path with more others; shared lists both', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/a.ts', 'src/b.ts']),
      E('o/r#2', 2, ['src/a.ts', 'src/b.ts']),
      E('o/r#3', 3, ['src/b.ts'])
    ]);
    const one = hot.get('o/r#1');
    expect(one.path).toBe('src/b.ts');
    expect(one.shared.map((s) => s.path)).toEqual(['src/b.ts', 'src/a.ts']);
  });

  it('tie on others-count picks the lexicographically smallest path', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/z.ts', 'src/a.ts']),
      E('o/r#2', 2, ['src/z.ts', 'src/a.ts'])
    ]);
    expect(hot.get('o/r#1').path).toBe('src/a.ts');
  });

  it('cross-repo: same path in different repos flags neither', () => {
    const hot = computeHotFiles([
      E('a/x#5', 5, ['README.md']), E('b/y#9', 9, ['README.md'])
    ]);
    expect(hot.size).toBe(0);
  });

  it('cross-repo: same number in different repos never collapses', () => {
    const hot = computeHotFiles([
      E('a/x#5', 5, ['src/same.ts']), E('b/y#5', 5, ['src/same.ts'])
    ]);
    expect(hot.size).toBe(0);
  });

  it('cross-repo: a same-repo third PR flags only against its repo-mate', () => {
    const hot = computeHotFiles([
      E('a/x#5', 5, ['README.md']), E('b/y#9', 9, ['README.md']), E('a/x#7', 7, ['README.md'])
    ]);
    expect(hot.get('a/x#5').others).toEqual([7]);
    expect(hot.get('a/x#7').others).toEqual([5]);
    expect(hot.has('b/y#9')).toBe(false);
  });
});

describe('computeHotFiles same-stack exclusion (5090473969)', () => {
  it('two same-stack PRs sharing a file flag neither (stackId)', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/shared.ts'], { stackId: 'o/r#1' }),
      E('o/r#2', 2, ['src/shared.ts'], { stackId: 'o/r#1' })
    ]);
    expect(hot.size).toBe(0);
  });

  it('two same-stack PRs sharing a file flag neither (stackPeers)', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/shared.ts'], { stackPeers: ['o/r#2'] }),
      E('o/r#2', 2, ['src/shared.ts'], { stackPeers: ['o/r#1'] })
    ]);
    expect(hot.size).toBe(0);
  });

  it('same-stack pair plus an unrelated same-repo PR: flags only against the unrelated one', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/shared.ts'], { stackId: 'o/r#1' }),
      E('o/r#2', 2, ['src/shared.ts'], { stackId: 'o/r#1' }),
      E('o/r#3', 3, ['src/shared.ts'])
    ]);
    expect(hot.get('o/r#1').others).toEqual([3]);
    expect(hot.get('o/r#2').others).toEqual([3]);
    expect(hot.get('o/r#3').others).toEqual([1, 2]);
  });

  it('different stacks in the same repo still flag each other', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/shared.ts'], { stackId: 'o/r#1' }),
      E('o/r#2', 2, ['src/shared.ts'], { stackId: 'o/r#2' })
    ]);
    expect(hot.get('o/r#1').others).toEqual([2]);
    expect(hot.get('o/r#2').others).toEqual([1]);
  });

  it('an unstacked PR (null stackId) is not excluded by another null stackId', () => {
    const hot = computeHotFiles([
      E('o/r#1', 1, ['src/shared.ts'], { stackId: null }),
      E('o/r#2', 2, ['src/shared.ts'], { stackId: null })
    ]);
    expect(hot.get('o/r#1').others).toEqual([2]);
  });
});
