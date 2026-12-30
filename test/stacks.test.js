// buildStacks: stack derivation from commit ancestry.
// Ported from the original node harness; assertions unchanged (the
// harness compared Maps via sorted JSON entries; toEqual on the
// object form is the same comparison).
const { loadFunctions } = require('./extract-functions');

const { buildStacks } = loadFunctions(['buildStacks']);
const S = (c) => c.repeat(40); // fake sha from a char
const E = (key, number, headSha, commitShas) => ({ key, number, headSha, commitShas });
const asObject = (map) => Object.fromEntries(map);

describe('buildStacks', () => {
  it('linear chain of 3', () => {
    expect(asObject(buildStacks([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')]),
      E('C', 3, S('c'), [S('a'), S('b'), S('c')])
    ]))).toEqual({
      A: { parentKey: null, parentNumber: null, position: 1, length: 3 },
      B: { parentKey: 'A', parentNumber: 1, position: 2, length: 3 },
      C: { parentKey: 'B', parentNumber: 2, position: 3, length: 3 }
    });
  });

  it('branching', () => {
    expect(asObject(buildStacks([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')]),
      E('C', 3, S('c'), [S('a'), S('c')]),
      E('D', 4, S('d'), [S('a'), S('b'), S('d')])
    ]))).toEqual({
      A: { parentKey: null, parentNumber: null, position: 1, length: 3 },
      B: { parentKey: 'A', parentNumber: 1, position: 2, length: 3 },
      C: { parentKey: 'A', parentNumber: 1, position: 2, length: 2 },
      D: { parentKey: 'B', parentNumber: 2, position: 3, length: 3 }
    });
  });

  it('unstacked', () => {
    expect(asObject(buildStacks([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('b')])
    ]))).toEqual({});
  });

  it('missing data', () => {
    expect(asObject(buildStacks([
      E('A', 1, null, []),
      E('B', 2, S('b'), []),
      E('C', 3, S('c'), null)
    ]))).toEqual({});
  });

  it('duplicate heads', () => {
    expect(asObject(buildStacks([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('a'), [S('a')])
    ]))).toEqual({});
  });

  it('parent off-page', () => {
    expect(asObject(buildStacks([
      E('B', 2, S('b'), [S('x'), S('b')])
    ]))).toEqual({});
  });

  it('cycle', () => {
    expect(asObject(buildStacks([
      E('A', 1, S('a'), [S('b'), S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')])
    ]))).toEqual({});
  });

  it('deepest parent wins', () => {
    expect(asObject(buildStacks([
      E('A', 1, S('a'), [S('a')]),
      E('B', 2, S('b'), [S('a'), S('b')]),
      E('C', 3, S('c'), [S('a'), S('b'), S('x'), S('c')])
    ]))).toEqual({
      A: { parentKey: null, parentNumber: null, position: 1, length: 3 },
      B: { parentKey: 'A', parentNumber: 1, position: 2, length: 3 },
      C: { parentKey: 'B', parentNumber: 2, position: 3, length: 3 }
    });
  });
});
