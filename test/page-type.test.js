// Which pages the script treats as a pull request list.
//
// The list rendering (file/line stats, stack badges) runs on any page
// whose rows link to pull requests. GitHub shows such lists both on the
// cross-repository dashboard (/pulls, /pulls/*) and on each repository's
// own list (/owner/repo/pulls, plus the older /owner/repo/pulls/<author>
// filter path GitHub still serves), which uses the same list-item rows.
const { loadFunctions } = require('./extract-functions');

const { isPullListPage, isIndividualPrPage } = loadFunctions(['isPullListPage', 'isIndividualPrPage']);

// Both checks read the browser's location, so each test sets the path.
function arrangeFakeLocation(pathname) {
  vi.stubGlobal('location', { pathname });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isPullListPage', () => {
  it.each([
    '/pulls',
    '/pulls/review-requested',
    '/pulls/inbox',
    '/octo/repo/pulls',
    '/octo/repo/pulls/',
    '/octo/repo/pulls/octocat'
  ])('treats %s as a pull request list', (pathname) => {
    arrangeFakeLocation(pathname);
    expect(isPullListPage()).toBe(true);
  });

  it.each([
    '/octo/repo',
    '/octo/repo/pull/12',
    '/octo/repo/pull/12/files',
    '/octo/repo/issues',
    '/octo/repo/pulls/extra/segments',
    '/octo/pulls',
    '/notifications',
    '/'
  ])('does not treat %s as a pull request list', (pathname) => {
    arrangeFakeLocation(pathname);
    expect(isPullListPage()).toBe(false);
  });
});

describe('isIndividualPrPage', () => {
  it('still owns a single pull request page, not the repository list', () => {
    arrangeFakeLocation('/octo/repo/pull/12');
    expect(isIndividualPrPage()).toBe(true);
    arrangeFakeLocation('/octo/repo/pulls');
    expect(isIndividualPrPage()).toBe(false);
  });
});
