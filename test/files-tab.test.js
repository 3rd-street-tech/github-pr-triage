// Finding the current PR's Files tab after a client-side navigation.
//
// GitHub's Turbo navigation updates the URL when the visit starts, before
// the new page has rendered. The render must therefore wait for the Files
// tab of the PR in the URL, and never write into the tab left over from
// the page being navigated away from.
const { loadFunctions } = require('./extract-functions');

const { findFilesTab, waitForFilesTab, parsePrFromPath } = loadFunctions([
  'findFilesTab',
  'waitForFilesTab',
  'parsePrFromPath'
]);

function arrangeFakeTab(href) {
  const fakeTab = {
    getAttribute: (name) => (name === 'href' ? href : null),
    closest: (selector) => (selector === 'a[href]' && href != null ? fakeTab : null)
  };
  return fakeTab;
}

function arrangeFakeDocument(tabs) {
  const fakeDocument = { tabs };
  fakeDocument.querySelectorAll = () => fakeDocument.tabs;
  return fakeDocument;
}

describe('findFilesTab', () => {
  const pr = parsePrFromPath('/octo/repo/pull/12');

  beforeEach(() => {
    globalThis.location = { origin: 'https://github.com' };
  });

  afterEach(() => {
    delete globalThis.document;
    delete globalThis.location;
  });

  it('returns the tab whose link is under the current PR', () => {
    const fakeTab = arrangeFakeTab('/octo/repo/pull/12/files');
    globalThis.document = arrangeFakeDocument([fakeTab]);
    expect(findFilesTab(pr)).toBe(fakeTab);
  });

  it('accepts the /changes route and an absolute href', () => {
    const fakeTab = arrangeFakeTab('https://github.com/octo/repo/pull/12/changes');
    globalThis.document = arrangeFakeDocument([fakeTab]);
    expect(findFilesTab(pr)).toBe(fakeTab);
  });

  it("skips the previous PR's tab still on the page", () => {
    globalThis.document = arrangeFakeDocument([arrangeFakeTab('/octo/repo/pull/11/files')]);
    expect(findFilesTab(pr)).toBeNull();
  });

  it('does not treat PR 120 as PR 12', () => {
    globalThis.document = arrangeFakeDocument([arrangeFakeTab('/octo/repo/pull/120/files')]);
    expect(findFilesTab(pr)).toBeNull();
  });

  it('matches owner and repo case-insensitively', () => {
    const fakeTab = arrangeFakeTab('/octo/repo/pull/12/files');
    globalThis.document = arrangeFakeDocument([fakeTab]);
    expect(findFilesTab(parsePrFromPath('/Octo/Repo/pull/12'))).toBe(fakeTab);
  });

  it('picks the current PR when both the old and new tabs are present', () => {
    const fakeNewTab = arrangeFakeTab('/octo/repo/pull/12/files');
    globalThis.document = arrangeFakeDocument([arrangeFakeTab('/octo/repo/pull/11/files'), fakeNewTab]);
    expect(findFilesTab(pr)).toBe(fakeNewTab);
  });

  it('returns null when no tab is rendered yet', () => {
    globalThis.document = arrangeFakeDocument([]);
    expect(findFilesTab(pr)).toBeNull();
  });
});

describe('waitForFilesTab', () => {
  const pr = parsePrFromPath('/octo/repo/pull/12');

  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.location = { origin: 'https://github.com' };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.document;
    delete globalThis.location;
  });

  it('resolves with the tab once the new page renders it', async () => {
    const fakeDocument = arrangeFakeDocument([arrangeFakeTab('/octo/repo/pull/11/files')]);
    globalThis.document = fakeDocument;
    const fakeTab = arrangeFakeTab('/octo/repo/pull/12/files');

    const pending = waitForFilesTab(pr, () => true, 5_000, 100);
    await vi.advanceTimersByTimeAsync(1_000);
    fakeDocument.tabs = [fakeTab];
    await vi.advanceTimersByTimeAsync(200);

    await expect(pending).resolves.toBe(fakeTab);
  });

  it('resolves null after the timeout when the tab never appears', async () => {
    globalThis.document = arrangeFakeDocument([]);

    const pending = waitForFilesTab(pr, () => true, 1_000, 100);
    await vi.advanceTimersByTimeAsync(1_200);

    await expect(pending).resolves.toBeNull();
  });

  it('stops polling once the user has navigated away', async () => {
    const fakeDocument = arrangeFakeDocument([]);
    const spyQuerySelectorAll = vi.spyOn(fakeDocument, 'querySelectorAll');
    globalThis.document = fakeDocument;
    let current = true;

    const pending = waitForFilesTab(pr, () => current, 10_000, 100);
    await vi.advanceTimersByTimeAsync(250);
    current = false;
    const callsWhenLeft = spyQuerySelectorAll.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toBeNull();
    expect(spyQuerySelectorAll.mock.calls.length).toBe(callsWhenLeft);
  });
});
