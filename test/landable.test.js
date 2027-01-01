// computeChainRoles: which listed stack member is at the bottom of
// its listed stack (the badge's "bottom of listed stack").
// Ported from the original node harness; assertions unchanged.
const { loadFunctions } = require('./extract-functions');

const { buildStacks, computeChainRoles } = loadFunctions(['buildStacks', 'computeChainRoles']);
const S = (c) => c.repeat(40);
const E = (key, number, headSha, commitShas) => ({ key, number, headSha, commitShas });
const rolesFor = (entries) => Object.fromEntries(computeChainRoles(buildStacks(entries)));

describe('computeChainRoles', () => {
  it('linear chain of 3', () => {
    expect(rolesFor([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')]),
      E('C', 3, S('c'), [S('a'), S('b'), S('c')])
    ])).toEqual({
      A: { next: true, waiting: false },
      B: { next: false, waiting: true },
      C: { next: false, waiting: true }
    });
  });

  it('chain of 2', () => {
    expect(rolesFor([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')])
    ])).toEqual({
      A: { next: true, waiting: false },
      B: { next: false, waiting: true }
    });
  });

  it('branching', () => {
    expect(rolesFor([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')]),
      E('C', 3, S('c'), [S('a'), S('c')]),
      E('D', 4, S('d'), [S('a'), S('b'), S('d')])
    ])).toEqual({
      A: { next: true, waiting: false },
      B: { next: false, waiting: true },
      C: { next: false, waiting: true },
      D: { next: false, waiting: true }
    });
  });

  it('two chains', () => {
    expect(rolesFor([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')]),
      E('X', 9, S('x'), [S('x')]),
      E('Y', 10, S('y'), [S('x'), S('y')])
    ])).toEqual({
      A: { next: true, waiting: false },
      B: { next: false, waiting: true },
      X: { next: true, waiting: false },
      Y: { next: false, waiting: true }
    });
  });

  it('unstacked', () => {
    expect(rolesFor([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('b')])
    ])).toEqual({});
  });

  it('direct map', () => {
    expect(Object.fromEntries(computeChainRoles(new Map([
      ['A', { parentKey: null, parentNumber: null, position: 1, length: 2 }],
      ['B', { parentKey: 'A', parentNumber: 1, position: 2, length: 2 }]
    ])))).toEqual({
      A: { next: true, waiting: false },
      B: { next: false, waiting: true }
    });
  });

  it('filtered view: listed bottom of a partial chain is still only the listed bottom', () => {
    // The parent P is not listed (filtered view), so B has no listed
    // parent and C is listed above B. computeChainRoles is defined over
    // the listed rows only: B is the bottom of the *listed* stack, and
    // the badge wording says exactly that (bottom of listed stack) —
    // it does not claim B can land before its unlisted parent.
    expect(rolesFor([
      E('B', 2, S('b'), [S('p'), S('b')]),
      E('C', 3, S('c'), [S('p'), S('b'), S('c')])
    ])).toEqual({
      B: { next: true, waiting: false },
      C: { next: false, waiting: true }
    });
  });
});

describe('badge wording guard', () => {
  it('says bottom of listed stack, never next to land', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'github-pr-files-lines-count.user.js'), 'utf8');
    expect(src).toContain('bottom of listed stack');
    expect(src).not.toContain('▶ next to land');
  });
});
