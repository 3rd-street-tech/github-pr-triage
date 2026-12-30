// truncateAtHead: stray SHAs past the head commit must not invent
// stack relationships. Ported from the original node harness.
const { loadFunctions } = require('./extract-functions');

const { truncateAtHead } = loadFunctions(['truncateAtHead']);
const S = (c) => c.repeat(40);

describe('truncateAtHead', () => {
  it('stray sha after head dropped', () => {
    expect(truncateAtHead([S('a'), S('b'), S('x')], S('b'))).toEqual([S('a'), S('b')]);
  });
  it('head last: unchanged', () => {
    expect(truncateAtHead([S('a'), S('b')], S('b'))).toEqual([S('a'), S('b')]);
  });
  it('head absent: unchanged', () => {
    expect(truncateAtHead([S('a'), S('b')], S('z'))).toEqual([S('a'), S('b')]);
  });
  it('null head: unchanged', () => {
    expect(truncateAtHead([S('a')], null)).toEqual([S('a')]);
  });
  it('empty list', () => {
    expect(truncateAtHead([], S('a'))).toEqual([]);
  });
});
