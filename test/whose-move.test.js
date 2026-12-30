// Whose-move badge: PR author extraction, timeline signals, the
// assigned-reviewer mapping, and the deriveWhoseMove state machine.
// Includes the fixture test pinning Duet's blocking finding
// 5090473700 (comment-only reviews never counted as reviewer
// engagement).
const { loadFunctions, readFixture } = require('./extract-functions');

const { extractPrAuthor, indexTimelineSignals, assignedReviewerFor, deriveWhoseMove } = loadFunctions(
  ['extractPrAuthor', 'indexTimelineSignals', 'assignedReviewerFor', 'deriveWhoseMove']
);

const HEAD = '1234567890abcdef1234567890abcdef12345678';
const duet = assignedReviewerFor('echo-3st');
const base = { author: 'echo-3st', assigned: duet, summary: null, reviews: [], signals: null, headSha: HEAD };
const signals = (over) => Object.assign(
  { reviewPosById: new Map(), comments: [], commitPosBySha: new Map(), reviewEngagements: [] }, over);

describe('assignedReviewerFor', () => {
  it('Echo -> Duet', () => {
    expect(assignedReviewerFor('echo-3st')).toEqual({ login: 'claude-duet-3st', label: 'Duet', selfReview: false });
  });
  it('Duet -> Echo', () => {
    expect(assignedReviewerFor('claude-duet-3st')).toEqual({ login: 'echo-3st', label: 'Echo', selfReview: false });
  });
  it('Bryant -> self-review', () => {
    expect(assignedReviewerFor('bxthings')).toEqual({ login: null, label: null, selfReview: true });
  });
  it('unknown author -> null, and null -> null', () => {
    expect(assignedReviewerFor('someone-else')).toBeNull();
    expect(assignedReviewerFor(null)).toBeNull();
  });
  it('logins compare case-insensitively', () => {
    expect(assignedReviewerFor('ECHO-3ST').label).toBe('Duet');
  });
});

describe('extractPrAuthor', () => {
  it('reads the payload author on the fixture page', () => {
    expect(extractPrAuthor(readFixture('comment-only-review.html'))).toBe('echo-3st');
  });
  it('garbage and empty input yield null', () => {
    expect(extractPrAuthor('<html>no payload here</html>')).toBeNull();
    expect(extractPrAuthor('')).toBeNull();
    expect(extractPrAuthor(null)).toBeNull();
  });
  it('an author object outside the pullRequest window is not used', () => {
    expect(extractPrAuthor('{"repository":{"author":{"login":"not-the-author"}}}')).toBeNull();
  });
});

describe('indexTimelineSignals', () => {
  const page = `
    <a href="/o/r/pull/9/commits/${HEAD}">head</a>
    <div id="issuecomment-11"><a class="author" href="/claude-duet-3st">claude-duet-3st</a> a comment</div>
    <div id="pullrequestreview-22"><a class="author" href="/echo-3st">echo-3st</a> approved these changes</div>`;
  const sig = indexTimelineSignals(page);
  it('indexes review anchors, comments with commenters, and commit positions', () => {
    expect(sig.reviewPosById.get('22')).toBeGreaterThan(0);
    expect(sig.comments).toEqual([{ commenter: 'claude-duet-3st', pos: sig.comments[0].pos }]);
    expect(sig.commitPosBySha.get(HEAD)).toBeGreaterThanOrEqual(0);
  });
  it('records the review engagement with its reviewer and position', () => {
    expect(sig.reviewEngagements.length).toBe(1);
    expect(sig.reviewEngagements[0].reviewer).toBe('echo-3st');
    expect(sig.reviewEngagements[0].reviewId).toBe('22');
    expect(sig.reviewEngagements[0].pos).toBe(sig.reviewPosById.get('22'));
  });
  it('a review block with no author anchor contributes no engagement', () => {
    const s2 = indexTimelineSignals('<div id="pullrequestreview-33">reviewed, no anchor</div>');
    expect(s2.reviewEngagements).toEqual([]);
    expect(s2.reviewPosById.get('33')).toBeGreaterThanOrEqual(0);
  });
});

describe('deriveWhoseMove: verdict precedence (rules 1-3)', () => {
  it('current CHANGES_REQUESTED -> AUTHOR', () => {
    expect(deriveWhoseMove({ ...base, summary: { state: 'CHANGES_REQUESTED', current: true, perReviewer: [] } }))
      .toEqual({ state: 'AUTHOR', label: "🛠 author's move", basis: 'changes requested at the current head' });
  });
  it('current APPROVED -> BRYANT', () => {
    expect(deriveWhoseMove({ ...base, summary: { state: 'APPROVED', current: true, perReviewer: [] } }))
      .toEqual({ state: 'BRYANT', label: '👀 Bryant', basis: 'approved at the current head' });
  });
  it('stale standing verdict -> REVIEWER', () => {
    expect(deriveWhoseMove({ ...base, summary: { state: 'APPROVED', current: false, perReviewer: [] } }).state)
      .toBe('REVIEWER');
  });
  it('unknown author with a current CR still -> AUTHOR (rules 1-3 need no author)', () => {
    expect(deriveWhoseMove({ ...base, author: null, assigned: null, summary: { state: 'CHANGES_REQUESTED', current: true, perReviewer: [] } }).state)
      .toBe('AUTHOR');
  });
  it('unknown author with no verdict -> no badge', () => {
    expect(deriveWhoseMove({ ...base, author: null, assigned: null })).toBeNull();
    expect(deriveWhoseMove(null)).toBeNull();
  });
});

describe('deriveWhoseMove: last-speaker logic (rule 4)', () => {
  it('reviewer review after the head push -> AUTHOR (reviewer spoke last)', () => {
    const sig = signals({ reviewPosById: new Map([['7', 500]]), commitPosBySha: new Map([[HEAD, 100]]) });
    const out = deriveWhoseMove({ ...base, reviews: [{ reviewId: '7', reviewer: 'claude-duet-3st', state: 'COMMENTED', commitSha: null }], signals: sig });
    expect(out).toEqual({ state: 'AUTHOR', label: "🛠 author's move", basis: 'reviewer spoke last' });
  });
  it('head push after the reviewer last review -> REVIEWER (author acted last)', () => {
    const sig = signals({ reviewPosById: new Map([['7', 100]]), commitPosBySha: new Map([[HEAD, 500]]) });
    const out = deriveWhoseMove({ ...base, reviews: [{ reviewId: '7', reviewer: 'claude-duet-3st', state: 'COMMENTED', commitSha: null }], signals: sig });
    expect(out.state).toBe('REVIEWER');
    expect(out.basis).toBe('author acted last');
  });
  it('reviewer comment after the head push -> AUTHOR', () => {
    const sig = signals({ comments: [{ commenter: 'claude-duet-3st', pos: 500 }], commitPosBySha: new Map([[HEAD, 100]]) });
    expect(deriveWhoseMove({ ...base, signals: sig }).state).toBe('AUTHOR');
  });
  it('tied positions -> DISCUSSION', () => {
    const sig = signals({ comments: [{ commenter: 'claude-duet-3st', pos: 100 }], commitPosBySha: new Map([[HEAD, 100]]) });
    expect(deriveWhoseMove({ ...base, signals: sig }).state).toBe('DISCUSSION');
  });
  it('engaged with no positions -> DISCUSSION', () => {
    const out = deriveWhoseMove({ ...base, reviews: [{ reviewId: null, reviewer: 'claude-duet-3st', state: 'COMMENTED', commitSha: null }], signals: signals({}) });
    expect(out.state).toBe('DISCUSSION');
  });
  it('assigned reviewer never engaged -> REVIEWER, awaiting first review', () => {
    expect(deriveWhoseMove({ ...base, signals: signals({}) }))
      .toEqual({ state: 'REVIEWER', label: '⏳ Duet', basis: 'awaiting first review' });
  });
  it('DISMISSED-only engagement does not count -> awaiting first review', () => {
    const out = deriveWhoseMove({ ...base, reviews: [{ reviewId: '9', reviewer: 'claude-duet-3st', state: 'DISMISSED', commitSha: null }], signals: signals({ reviewPosById: new Map([['9', 500]]) }) });
    expect(out.basis).toBe('awaiting first review');
  });
  it('Bryant-authored PR renders the Bryant-local labels', () => {
    const bryant = { author: 'bxthings', assigned: assignedReviewerFor('bxthings'), summary: null, reviews: [], signals: signals({}), headSha: HEAD };
    expect(deriveWhoseMove(bryant)).toEqual({ state: 'REVIEWER', label: '⏳ Bryant · local review', basis: 'awaiting first review' });
    expect(deriveWhoseMove({ ...bryant, summary: { state: 'APPROVED', current: true, perReviewer: [] } }).label).toBe('👀 Bryant · decide');
  });
  it("Duet-authored PR names Echo as the reviewer", () => {
    const out = deriveWhoseMove({ author: 'claude-duet-3st', assigned: assignedReviewerFor('claude-duet-3st'), summary: null, reviews: [], signals: signals({}), headSha: HEAD });
    expect(out.label).toBe('⏳ Echo');
  });
});

describe('blocking fix 5090473700: comment-only reviews count as engagement', () => {
  const html = readFixture('comment-only-review.html');
  const sig = indexTimelineSignals(html);
  it('the fixture review anchor is indexed and its reviewer is read from the author anchor', () => {
    expect(sig.reviewPosById.has('6549953602')).toBe(true);
    expect(sig.reviewEngagements).toEqual([
      { reviewer: 'claude-duet-3st', reviewId: '6549953602', pos: sig.reviewPosById.get('6549953602') }
    ]);
  });
  it('a comment-only review makes it the author\'s move, not "awaiting first review"', () => {
    // No verdict machinery is involved: extractReviews yields no
    // entry for a "reviewed ... left a comment" header, so reviews
    // is [] and summary is null — exactly Duet's evidence setup.
    const out = deriveWhoseMove({
      author: extractPrAuthor(html),
      assigned: assignedReviewerFor(extractPrAuthor(html)),
      summary: null,
      reviews: [],
      signals: sig,
      headSha: HEAD
    });
    expect(out.state).toBe('AUTHOR');
    expect(out.basis).toBe('reviewer spoke last');
  });
  it('an author-side review engagement does not move the reviewer side', () => {
    const sig2 = signals({ reviewEngagements: [{ reviewer: 'echo-3st', reviewId: '1', pos: 500 }], commitPosBySha: new Map([[HEAD, 100]]) });
    expect(deriveWhoseMove({ ...base, signals: sig2 }).basis).toBe('awaiting first review');
  });
});
