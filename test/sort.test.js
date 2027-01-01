// Rush sort: the ordering key, the ordering itself, and the
// stateful record/sort/restore behavior against a fake DOM —
// including the two review regressions (re-recording must not
// canonize the sort; subset renders must not prune the recording).
// Ported from the original node harness; assertions unchanged.
const { loadFunctions, extractFunction, readScript } = require('./extract-functions');

const { rushSortLines, orderForRushSort } = loadFunctions(['rushSortLines', 'orderForRushSort']);

const I = (cum, own) => ({
  counts: cum === null ? undefined : { changedLines: cum },
  ownCounts: own === null || own === undefined ? undefined : { changedLines: own }
});

describe('rushSortLines', () => {
  it('own lines preferred', () => {
    expect(rushSortLines(I(2337, 41))).toBe(41);
  });
  it('cumulative fallback', () => {
    expect(rushSortLines(I(2337, null))).toBe(2337);
  });
  it('no counts at all', () => {
    expect(rushSortLines(I(null, null))).toBeNull();
  });
  it('own of zero is a real number', () => {
    expect(rushSortLines(I(500, 0))).toBe(0);
  });
});

describe('orderForRushSort', () => {
  it('ascending order', () => {
    expect(orderForRushSort([I(300), I(10), I(200)])).toEqual([1, 2, 0]);
  });
  it('stacked PR sorts by own lines', () => {
    expect(orderForRushSort([I(50), I(2337, 41), I(100)])).toEqual([1, 0, 2]);
  });
  it('countless rows last, stable', () => {
    expect(orderForRushSort([I(null), I(10), I(null), I(5)])).toEqual([3, 1, 0, 2]);
  });
  it('stable on ties', () => {
    expect(orderForRushSort([I(10), I(10), I(10)])).toEqual([0, 1, 2]);
  });
  it('stable on own-line ties', () => {
    expect(orderForRushSort([I(900, 10), I(10), I(800, 10)])).toEqual([0, 1, 2]);
  });
  it('empty list', () => {
    expect(orderForRushSort([])).toEqual([]);
  });
  it('single row', () => {
    expect(orderForRushSort([I(7)])).toEqual([0]);
  });
  it('identity ordering restores the original sequence', () => {
    const items = [I(300), I(10), I(200), I(10)];
    const order = orderForRushSort(items);
    const sorted = order.map((i) => items[i]);
    const restored = [...Array(items.length).keys()].map((origIdx) =>
      sorted[order.indexOf(origIdx)]);
    expect(restored.map((it) => it.counts.changedLines)).toEqual([300, 10, 200, 10]);
  });
});

// Stateful sort/restore against a fake DOM. The sort functions share
// module-level state declarations, which are extracted alongside.
function loadSortSandbox() {
  const srcAll = readScript();
  const decls = srcAll.match(/let rushSortOn = false;[\s\S]*?let rushItems = \[\];/)[0];
  const names = ['rushSortLines', 'orderForRushSort', 'rushParentIsFlex', 'recordOriginalOrder', 'applyRushSort', 'restoreRushOrder', 'removeRushToggle'];
  const code = names.map((n) => extractFunction(srcAll, n)).join('\n');
  const factory = new Function(`
    ${decls}
    ${code}
    return { recordOriginalOrder, applyRushSort, restoreRushOrder, removeRushToggle,
             recorded: () => [...rushOriginalOrder.values()].map((rows) => rows.map((r) => r.name)) };
  `);
  return factory.call({});
}

const makeParent = () => ({
  children: [],
  style: {},
  appendChild(row) {
    const i = this.children.indexOf(row);
    if (i >= 0) this.children.splice(i, 1);
    this.children.push(row);
    row.parentElement = this;
    return row;
  },
  insertBefore(row, anchor) {
    const i = this.children.indexOf(row);
    if (i >= 0) this.children.splice(i, 1);
    const at = anchor ? this.children.indexOf(anchor) : -1;
    if (at >= 0) this.children.splice(at, 0, row);
    else this.children.push(row);
    row.parentElement = this;
    return row;
  }
});
const makeRow = (parent, name) => {
  const row = { name, parentElement: parent, style: {} };
  parent.children.push(row);
  return row;
};
const item = (row, lines) => ({ row, counts: { changedLines: lines } });
const rowNames = (parent) => parent.children.map((r) => r.name);

describe('record / sort / restore against a fake DOM', () => {
  it('sorts, survives a re-render in sorted order, restores, and appends new rows last', () => {
    const S = loadSortSandbox();
    const P = makeParent();
    const A = makeRow(P, 'A'); const B = makeRow(P, 'B'); const C = makeRow(P, 'C');
    let items = [item(A, 300), item(B, 10), item(C, 200)];

    S.recordOriginalOrder(items);
    S.applyRushSort(items);
    expect(rowNames(P)).toEqual(['B', 'C', 'A']);
    expect(S.recorded()).toEqual([['A', 'B', 'C']]);

    // Re-render with the SAME row elements, now in sorted DOM order.
    items = [item(B, 10), item(C, 200), item(A, 300)];
    S.recordOriginalOrder(items);
    expect(S.recorded()).toEqual([['A', 'B', 'C']]);
    S.applyRushSort(items);
    expect(rowNames(P)).toEqual(['B', 'C', 'A']);
    S.restoreRushOrder();
    expect(rowNames(P)).toEqual(['A', 'B', 'C']);

    // A genuinely new row joins on a later render: it is appended to
    // the recording, sorts by its lines, and restores to the end.
    const D = makeRow(P, 'D');
    items = [item(A, 300), item(B, 10), item(C, 200), item(D, 50)];
    S.recordOriginalOrder(items);
    S.applyRushSort(items);
    expect(rowNames(P)).toEqual(['B', 'D', 'C', 'A']);
    S.restoreRushOrder();
    expect(rowNames(P)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('subset render keeps the full recording; a verifiably detached row is pruned', () => {
    const S = loadSortSandbox();
    const P = makeParent();
    const A = makeRow(P, 'A'); const B = makeRow(P, 'B'); const C = makeRow(P, 'C');
    S.recordOriginalOrder([item(A, 300), item(B, 10), item(C, 200)]);
    S.applyRushSort([item(A, 300), item(B, 10), item(C, 200)]);
    expect(rowNames(P)).toEqual(['B', 'C', 'A']);

    // Partial render: only A is surfaced; B and C remain in the DOM.
    S.recordOriginalOrder([item(A, 300)]);
    expect(S.recorded()).toEqual([['A', 'B', 'C']]);
    S.restoreRushOrder();
    expect(rowNames(P)).toEqual(['A', 'B', 'C']);

    // A row verifiably gone from the parent IS pruned from the recording.
    B.parentElement = null;
    P.children.splice(P.children.indexOf(B), 1);
    S.recordOriginalOrder([item(A, 300), item(C, 200)]);
    expect(S.recorded()).toEqual([['A', 'C']]);
  });
});

describe('orderForRushSort: stack-aware ordering (PR #4 finding 5089939321)', () => {
  const C = (key, cum, own, parentKey, position) => ({
    pr: { key },
    counts: { changedLines: cum },
    ownCounts: own === null || own === undefined ? undefined : { changedLines: own },
    stackInfo: parentKey === undefined ? undefined
      : { parentKey, parentNumber: null, position, length: 2 }
  });
  it('a small waiting PR does not float above its stack parent', () => {
    // Parent: 100 own lines, position 1. Waiting child: 5 own lines,
    // position 2. Unstacked row: 50 lines. Chain placed by its
    // smallest count (5), members kept in stack order, so the order
    // is parent, child, then the 50-line row — never child first.
    const items = [
      C('k-child', 105, 5, 'k-parent', 2),
      C('k-solo', 50, null),
      C('k-parent', 100, 100, null, 1)
    ];
    expect(orderForRushSort(items)).toEqual([2, 0, 1]);
  });
  it('unstacked rows sort as before when no stackInfo is present', () => {
    expect(orderForRushSort([I(300), I(10), I(200)])).toEqual([1, 2, 0]);
  });
  it('a chain with all counts failed sorts last, in stack order', () => {
    const items = [
      C('k-child', null, null, 'k-parent', 2),
      C('k-solo', 50, null),
      C('k-parent', null, null, null, 1)
    ];
    // Failed-count items have counts undefined in C() when cum null
    // is passed through changedLines: null is not a number, so both
    // chain members are countless and the chain goes last.
    expect(orderForRushSort(items)).toEqual([1, 2, 0]);
  });
});

describe('applyRushSort: footer anchor and flex path (PR #4 finding 5089939300)', () => {
  it('sorted rows stay before a non-row footer sibling; restore keeps it last', () => {
    const S = loadSortSandbox();
    const P = makeParent();
    const A = makeRow(P, 'A'); const B = makeRow(P, 'B'); const C = makeRow(P, 'C');
    const footer = { name: 'FOOTER', parentElement: P, style: {} };
    P.children.push(footer);
    const items = [item(A, 300), item(B, 10), item(C, 200)];
    S.recordOriginalOrder(items);
    S.applyRushSort(items);
    expect(rowNames(P)).toEqual(['B', 'C', 'A', 'FOOTER']);
    S.restoreRushOrder();
    expect(rowNames(P)).toEqual(['A', 'B', 'C', 'FOOTER']);
  });

  it('flex parent with a footer: every child gets an order, footer stays last', () => {
    const S = loadSortSandbox();
    const P = makeParent();
    P.style = { display: 'flex' };
    const A = makeRow(P, 'A'); const B = makeRow(P, 'B'); const C = makeRow(P, 'C');
    const footer = { name: 'FOOTER', parentElement: P, style: {} };
    P.children.push(footer);
    const items = [item(A, 300), item(B, 10), item(C, 200)];
    S.recordOriginalOrder(items);
    S.applyRushSort(items);
    // Visual order under flex: sort children by (order, DOM position).
    const visual = [...P.children].sort((x, y) =>
      (Number(x.style.order) || 0) - (Number(y.style.order) || 0));
    expect(visual.map((r) => r.name)).toEqual(['B', 'C', 'A', 'FOOTER']);
    S.restoreRushOrder();
    expect([...P.children].map((r) => r.style.order)).toEqual(['', '', '', '']);
  });

  it('removeRushToggle restores a flex sort before discarding its recording', () => {
    const S = loadSortSandbox();
    const P = makeParent();
    P.style = { display: 'flex' };
    const A = makeRow(P, 'A'); const B = makeRow(P, 'B');
    const items = [item(A, 300), item(B, 10)];
    S.recordOriginalOrder(items);
    S.applyRushSort(items);
    expect([A.style.order, B.style.order]).toEqual(['1', '0']);
    global.document = { getElementById: () => null };
    try {
      S.removeRushToggle();
    } finally {
      delete global.document;
    }
    expect([A.style.order, B.style.order]).toEqual(['', '']);
    expect(S.recorded()).toEqual([]);
  });

  it('flex parent: style.order is set and no nodes move; restore clears it', () => {
    const S = loadSortSandbox();
    const P = makeParent();
    P.style = { display: 'flex' };
    const A = makeRow(P, 'A'); const B = makeRow(P, 'B'); const C = makeRow(P, 'C');
    const items = [item(A, 300), item(B, 10), item(C, 200)];
    S.recordOriginalOrder(items);
    S.applyRushSort(items);
    expect(rowNames(P)).toEqual(['A', 'B', 'C']);
    expect([A.style.order, B.style.order, C.style.order]).toEqual(['2', '0', '1']);
    S.restoreRushOrder();
    expect([A.style.order, B.style.order, C.style.order]).toEqual(['', '', '']);
  });
});
