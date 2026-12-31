// 설계 2026-12-31-review-round-scope: UI 개편 검수의 종료 조건, 수정 확인 회차, 동시 검수, 반복 실패, 다시 보지 않은 기능.
// 생략한 이전 회차와 삭제한 이력 필드는 설계 2026-12-24-evidence-gate-relief를 따른다.
// 가상 데이터이며 실제 제품 검수 결과가 아니다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { validateDevelopmentEvidence, verifyReleaseDevelopmentEvidence } from '../scripts/release/verify-development-evidence.mjs';
import { ALL_FEATURES, APPROVED, DESIGN, SHA, context, evidence, inventory, plan, rounds, run } from './helpers/test-levels-fixture.mjs';

const REVIEWED = 'c'.repeat(40);
const REPORT = 'docs/qa/example/rounds-1-6.md';
const STATUS = { P: ['passed', 'passed'], F: ['failed', 'passed'], U: ['passed', 'failed'], B: ['blocked', 'blocked'], b: ['passed', 'blocked'] };
const minute = value => `2026-10-14T0${Math.floor(value / 60)}:${String(value % 60).padStart(2, '0')}:00Z`;
// 결과 문자열(예: 'FBP')로 회차를 만든다. 마지막이 아닌 실패·차단에는 해결 근거를 붙인다.
const roundsOf = (outcomes, first = 1) => [...outcomes].map((outcome, index) => {
  const [functional, ux] = STATUS[outcome];
  const result = status => ({ status, featureIds: ['create', 'store', 'purchase'], evidence: ['https://example.com/round'],
    ...(status !== 'passed' && index < outcomes.length - 1 ? { resolutionEvidence: 'https://example.com/resolved' } : {}) });
  return { ...rounds()[0], number: first + index, plannedAt: minute(60 + index * 10), startedAt: minute(61 + index * 10), completedAt: minute(65 + index * 10), functional: result(functional), ux: result(ux) };
});
const approval = (maxRound, approvedAt = minute(30)) => ({ approverKind: 'human', approver: 'owner', approvedAt, maxRound, evidence: 'https://example.com/extra' });
const redesign = (outcomes, { first = 1, changes = {}, ctx = {} } = {}) => ({
  document: evidence({ runs: [run('dev-full', 'godot-editor', ALL_FEATURES, { executor: 'review-agent' })], reviewRounds: roundsOf(outcomes, first), ...changes }),
  ctx: context({ plans: { [DESIGN]: { approved: true, plan: plan({ redesign: true, level: 'L3' }) } }, ...ctx }),
});
const check = f => validateDevelopmentEvidence(f.document, f.ctx);
const errorsOf = f => check(f).errors;

// AC-1: 전체 회차를 두 번 이상 마쳤고 마지막이 통과했으며 실패한 기능이 모두 그 뒤에 통과했으면 끝난다.
for (const [outcomes, done] of [
  ['PP', true], ['FP', true], ['UP', true], ['FFP', true], ['P', false], ['FBP', true],
  ['FPP', true], ['PFP', true], ['PBP', true], ['BP', false], ['BPP', true], ['FBPP', true], ['FbP', true], ['', false],
]) {
  test(`AC-1 rounds ${outcomes || '(none)'} ${done ? 'complete' : 'do not complete'} the redesign review`, () => {
    assert.deepEqual(errorsOf(redesign(outcomes)), done ? [] : ['UI_REVIEW_INCOMPLETE']);
  });
}
for (const outcomes of ['PPF', 'PPB', 'FFF']) {
  test(`AC-1 rounds ${outcomes} do not pass because the last round did not`, () => {
    const errors = errorsOf(redesign(outcomes));
    assert.ok(errors.includes('UI_REVIEW_INCOMPLETE')); assert.ok(errors.includes('UNRESOLVED_REVIEW 3-functional'));
  });
}
test('AC-4 blocked rounds do not count as a failure of the same feature', () => {
  assert.deepEqual(errorsOf(redesign('FBFP')), []);
  assert.deepEqual(errorsOf(redesign('BBFFP')), []);
  assert.ok(errorsOf(redesign('FFFP')).includes('EXTRA_ROUND_APPROVAL_REQUIRED'));
  assert.ok(errorsOf(redesign('FBFFP')).includes('EXTRA_ROUND_APPROVAL_REQUIRED'));
  assert.ok(errorsOf(redesign('FFFBP')).includes('EXTRA_ROUND_APPROVAL_REQUIRED'));
  assert.deepEqual(errorsOf(redesign('FBFFP', { changes: { additionalIterationApproval: approval(4) } })), []);
});
test('AC-1 a blocked round may miss core features but cannot name unknown ones', () => {
  const f = redesign('BPP'); f.document.reviewRounds[0].functional.featureIds = ['create'];
  assert.deepEqual(errorsOf(f), []);
  f.document.reviewRounds[0].ux.featureIds = ['missing'];
  assert.deepEqual(errorsOf(f), ['FEATURE_COVERAGE ux-1']);
});
for (const [name, change, expected] of [
  ['misses a core feature', r => { r[1].functional.featureIds = ['create']; }, 'FEATURE_COVERAGE functional-2'],
  ['is reviewed by the implementer', r => { r[1].reviewer = ' Author-Agent '; }, 'INDEPENDENT_REVIEW_REQUIRED'],
  ['is planned before the previous round ended', r => { r[1].plannedAt = r[0].startedAt; }, 'ROUND_OVERLAP'],
  ['skips a number', r => { r[1].number = 3; }, 'ROUND_SEQUENCE'],
]) {
  test(`AC-1 a completed round that ${name} is rejected`, () => {
    const f = redesign('PP'); change(f.document.reviewRounds);
    assert.ok(errorsOf(f).includes(expected), errorsOf(f).join('\n'));
  });
}
test('AC-1 a failed round keeps needing its resolution evidence', () => {
  const f = redesign('FPP'); delete f.document.reviewRounds[0].functional.resolutionEvidence;
  assert.deepEqual(errorsOf(f), ['UNRESOLVED_REVIEW 1-functional']);
});

// AC-2: 이력 필드는 없다. 앞 회차를 생략하면 실제 번호와 보고서 링크를 적는다.
for (const [name, change] of [
  ['reviewHistoryRecovery', d => { d.reviewHistoryRecovery = { reason: 'x', attempts: [], completedRounds: [] }; }],
  ['invalidInitialReviewHistory', d => { d.invalidInitialReviewHistory = { reason: 'x', rounds: [] }; }],
  ['reviewRounds[].interruption', d => { d.reviewRounds[0].interruption = { reason: 'x' }; }],
]) {
  test(`AC-2 the removed field ${name} is rejected`, () => {
    const f = redesign('PP'); change(f.document);
    assert.ok(errorsOf(f).some(error => /^EVIDENCE_SCHEMA .*additionalProperties$/u.test(error)));
  });
}
test('AC-2 evidence may start at its real round number with the earlier report', () => {
  assert.deepEqual(errorsOf(redesign('PP', { first: 7, changes: { priorReviewReport: REPORT } })), []);
  assert.deepEqual(errorsOf(redesign('PP', { first: 7 })), ['PRIOR_REVIEW_REPORT_REQUIRED']);
});
test('AC-4 the approval limit uses the real round number', () => {
  const errorsWith = additionalIterationApproval => errorsOf(redesign('FFFP', { first: 7, changes: { priorReviewReport: REPORT, additionalIterationApproval } }));
  assert.deepEqual(errorsWith(approval(10)), []);
  for (const rejected of [null, approval(9), approval(10, minute(95))]) assert.deepEqual(errorsWith(rejected), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
});
test('AC-2 omitted rounds never count as completed', () => {
  assert.deepEqual(errorsOf(redesign('P', { first: 3, changes: { priorReviewReport: REPORT } })), ['UI_REVIEW_INCOMPLETE']);
});
test('AC-2 the earlier report must be a file under docs/qa/<design>/', () => {
  for (const priorReviewReport of ['https://example.com/report', 'docs/qa/report.md', 'docs/qa/../../secret.md', '']) {
    assert.ok(errorsOf(redesign('PP', { changes: { priorReviewReport } })).some(error => error.startsWith('EVIDENCE_SCHEMA /priorReviewReport')), priorReviewReport);
  }
});

// 회차를 하나씩 적는다. at은 계획 시각(분), failed는 실패한 기능이며 false면 실패 목록을 적지 않은 옛 형식이다.
const CORE = ['create', 'store', 'purchase'];
const FIX = 'd'.repeat(40);
const reviews = (...specs) => {
  const f = redesign('');
  f.document.reviewRounds = specs.map(({ at, minutes = 5, outcome = 'P', scope, ids = CORE, failed, sha = SHA, reviewer = 'review-agent' }, index) => {
    const result = status => ({ status, featureIds: ids, evidence: ['https://example.com/round'],
      ...(status === 'failed' && failed ? { failedFeatureIds: failed } : {}),
      ...(status !== 'passed' && index < specs.length - 1 ? { resolutionEvidence: 'https://example.com/resolved' } : {}) });
    const [functional, ux] = STATUS[outcome];
    return { ...rounds()[0], number: index + 1, sourceSha: sha, reviewer, ...(scope ? { scope } : {}),
      plannedAt: minute(at), startedAt: minute(at + 1), completedAt: minute(at + 1 + minutes), functional: result(functional), ux: result(ux) };
  });
  return f;
};
const full = (at, changes = {}) => ({ at, ...changes });
const fixes = (at, ids, changes = {}) => ({ at, ids, scope: 'fixes', ...changes });

// AC-1·AC-2: 수정 확인 회차는 전체 회차 두 번 뒤에 실패한 기능만 다시 본다.
test('AC-1 a fixes round closes the review after two full rounds', () => {
  assert.deepEqual(errorsOf(reviews(full(60), full(70, { outcome: 'F', failed: ['store'] }), fixes(80, ['store']))), []);
  assert.deepEqual(errorsOf(reviews(full(60, { outcome: 'F', failed: ['create'] }), full(70, { outcome: 'U', failed: ['store'] }), fixes(80, ['store']))), []);
});
test('AC-2 a fixes round needs two completed full rounds before it', () => {
  assert.deepEqual(errorsOf(reviews(full(60, { outcome: 'F', failed: ['store'] }), fixes(70, ['store']))), ['FIXES_ROUND_BEFORE_FULL_REVIEWS', 'UI_REVIEW_INCOMPLETE']);
  assert.ok(errorsOf(reviews(full(60, { outcome: 'F', failed: ['store'] }), full(70, { outcome: 'B' }), fixes(80, ['store']))).includes('FIXES_ROUND_BEFORE_FULL_REVIEWS'));
});
test('AC-2 a fixes round covers every feature that has not passed yet', () => {
  const failedTwice = [full(60, { outcome: 'F', failed: ['create'] }), full(70, { outcome: 'U', failed: ['store', 'purchase'] })];
  assert.deepEqual(errorsOf(reviews(...failedTwice, fixes(80, ['store', 'purchase']))), []);
  assert.deepEqual(errorsOf(reviews(...failedTwice, fixes(80, ['store']))), ['FEATURE_COVERAGE functional-3', 'FEATURE_COVERAGE ux-3', 'UI_REVIEW_INCOMPLETE']);
  // 수정 확인에서 다시 실패한 기능만 다음 회차로 넘어간다.
  const again = fixes(80, ['store', 'purchase'], { outcome: 'F', failed: ['purchase'] });
  assert.deepEqual(errorsOf(reviews(...failedTwice, again, fixes(90, ['purchase']))), []);
  assert.ok(errorsOf(reviews(...failedTwice, again, fixes(90, ['store']))).includes('FEATURE_COVERAGE functional-4'));
});
test('AC-2 a fixes round judges both function and UX of a failed feature', () => {
  const f = reviews(full(60), full(70, { outcome: 'F', failed: ['store'] }), fixes(80, ['store']));
  f.document.reviewRounds[2].ux.featureIds = ['create'];
  assert.deepEqual(errorsOf(f), ['FEATURE_COVERAGE ux-3']);
});
test('AC-1 a feature outside the core passes again under the verdict it failed', () => {
  const withSettings = aspect => {
    const f = reviews(full(60), full(70, { outcome: 'F' }), full(80)), [, failed, last] = f.document.reviewRounds;
    failed.functional.featureIds = [...CORE, 'settings']; last[aspect].featureIds = [...CORE, 'settings'];
    return errorsOf(f);
  };
  assert.deepEqual(withSettings('functional'), []);
  assert.deepEqual(withSettings('ux'), ['UI_REVIEW_INCOMPLETE']);
});
test('AC-2 a failed round without failed features means every feature failed', () => {
  assert.deepEqual(errorsOf(reviews(full(60), full(70, { outcome: 'F' }), fixes(80, CORE))), []);
  assert.ok(errorsOf(reviews(full(60), full(70, { outcome: 'F' }), fixes(80, ['store']))).includes('FEATURE_COVERAGE functional-3'));
});
test('AC-2 a failure recorded in a blocked round still has to pass later', () => {
  const blocked = full(80, { outcome: 'B' });
  const withFailure = last => {
    const f = reviews(full(60), full(70), blocked, last);
    Object.assign(f.document.reviewRounds[2].functional, { status: 'failed', failedFeatureIds: ['store'] });
    return errorsOf(f);
  };
  assert.deepEqual(withFailure(fixes(90, ['store'])), []);
  assert.ok(withFailure(fixes(90, ['create'])).includes('FEATURE_COVERAGE functional-4'));
});
test('AC-2 a full round keeps covering every core feature', () => {
  for (const scope of [undefined, 'full']) {
    const errors = errorsOf(reviews(full(60), full(70), full(80, { ids: ['store'], scope })));
    assert.deepEqual(errors, ['FEATURE_COVERAGE functional-3', 'FEATURE_COVERAGE ux-3']);
  }
});
for (const [name, change] of [
  ['names a feature it did not review', r => { r.functional.failedFeatureIds = ['settings']; }],
  ['lists failed features on a passed verdict', r => { r.ux.failedFeatureIds = ['store']; }],
]) {
  test(`AC-2 a round that ${name} is rejected`, () => {
    const f = reviews(full(60), full(70, { outcome: 'F', failed: ['store'] }), full(80));
    change(f.document.reviewRounds[1]);
    assert.ok(errorsOf(f).some(error => /^FAILED_FEATURE_MISMATCH (functional|ux)-2$/u.test(error)), errorsOf(f).join('\n'));
  });
}
test('AC-2 the evidence format rejects unknown scopes and an empty failed list', () => {
  assert.ok(errorsOf(reviews(full(60), full(70, { scope: 'partial' }))).some(error => error.startsWith('EVIDENCE_SCHEMA /reviewRounds/1/scope')));
  assert.ok(errorsOf(reviews(full(60, { outcome: 'F', failed: [] }), full(70))).some(error => error.startsWith('EVIDENCE_SCHEMA /reviewRounds/0/functional/failedFeatureIds')));
});

// AC-3: 같은 후보의 전체 회차 둘은 검수자가 다르면 동시에 할 수 있다.
const second = { reviewer: 'second-agent' };
test('AC-3 two reviewers may run full rounds of one candidate at the same time', () => {
  assert.deepEqual(errorsOf(reviews(full(60, { minutes: 20 }), full(60, second))), []);
  assert.deepEqual(errorsOf(reviews(full(60, { minutes: 20, outcome: 'F', failed: ['store'] }), full(62, { ...second, outcome: 'F', failed: ['create'] }), fixes(90, ['store', 'create'], { sha: FIX }))), []);
});
for (const [name, specs] of [
  ['of different candidates', [full(60, { sha: FIX }), full(62, second)]],
  ['by one reviewer', [full(60), full(62, { reviewer: ' Review-Agent ' })]],
  ['that include a fixes round', [full(50, { minutes: 1 }), full(55, { minutes: 1 }), full(60), fixes(62, CORE, second)]],
  ['of three reviewers', [full(60), full(61, second), full(62, { reviewer: 'third-agent' })]],
  ['that start before an earlier parallel round ended', [full(60, { minutes: 20 }), full(60, second), fixes(70, ['store'])]],
]) {
  test(`AC-3 overlapping rounds ${name} are rejected`, () => {
    assert.ok(errorsOf(reviews(...specs)).includes('ROUND_OVERLAP'), errorsOf(reviews(...specs)).join('\n'));
  });
}
test('AC-3 a pass in a parallel round does not clear the failure the other reviewer found', () => {
  const failed = { outcome: 'F', failed: ['store'] };
  assert.deepEqual(errorsOf(reviews(full(60, failed), full(60, second))), ['UI_REVIEW_INCOMPLETE']);
  assert.deepEqual(errorsOf(reviews(full(60, failed), full(60, second), fixes(70, ['store']))), []);
});

// AC-4: 회차 수가 아니라 같은 기능의 세 번째 실패가 사람 승인을 요구한다.
const failing = (at, ...ids) => fixes(at, ids, { outcome: 'F', failed: ids });
test('AC-4 later rounds need no approval while different features fail', () => {
  assert.deepEqual(errorsOf(reviews(full(60, { outcome: 'F', failed: ['create'] }), full(70, { outcome: 'F', failed: ['store'] }), failing(80, 'store'),
    fixes(90, ['store', 'purchase'], { outcome: 'F', failed: ['purchase'] }), failing(100, 'purchase'), fixes(110, ['purchase']))), []);
});
test('AC-4 the round after the third failure of one feature needs prior approval', () => {
  const specs = [full(60, { outcome: 'F', failed: ['store'] }), full(70, { outcome: 'F', failed: ['store'] }), failing(80, 'store'), fixes(90, ['store'])];
  const errorsWith = additionalIterationApproval => { const f = reviews(...specs); f.document.additionalIterationApproval = additionalIterationApproval; return errorsOf(f); };
  for (const rejected of [null, approval(4, minute(91))]) assert.deepEqual(errorsWith(rejected), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
  assert.deepEqual(errorsWith(approval(4, minute(89))), []);
  // 승인받은 회차에서 통과하면 다른 기능의 이후 회차에는 승인이 필요 없다.
  specs[3] = fixes(90, ['store', 'create'], { outcome: 'F', failed: ['create'] }); specs.push(fixes(100, ['create']));
  assert.deepEqual(errorsWith(approval(4, minute(89))), []);
});
test('AC-4 a pass in between does not reset the failures of one feature', () => {
  assert.deepEqual(errorsOf(reviews(full(60, { outcome: 'F', failed: ['store'] }), full(70), failing(80, 'store'), failing(90, 'store'), fixes(100, ['store']))), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
});
test('AC-4 one defect found by two parallel reviewers counts as one failure', () => {
  const failed = { outcome: 'F', failed: ['store'] };
  assert.deepEqual(errorsOf(reviews(full(60, failed), full(60, { ...second, ...failed }), failing(70, 'store'), fixes(80, ['store']))), []);
  assert.deepEqual(errorsOf(reviews(full(60, failed), full(60, { ...second, ...failed }), failing(70, 'store'), failing(80, 'store'), fixes(90, ['store']))), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
});

// AC-5: 전체 검수 뒤 바뀌었지만 이후 회차가 다루지 않은 기능은 알리기만 한다.
const reviewedEarlier = (files, changes = {}) => {
  const f = redesign('PP', { ctx: { reviewedChanges: { [REVIEWED]: files } }, changes });
  f.document.reviewRounds.forEach(round => { round.sourceSha = REVIEWED; });
  return f;
};
test('AC-5 features changed after the last full round are reported without failing', () => {
  const result = check(reviewedEarlier(['src/create/form.ts', 'docs/readme.md']));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.unreviewedChanges, { round: 2, sourceSha: REVIEWED, featureIds: ['create'] });
  assert.deepEqual(check(reviewedEarlier([])).unreviewedChanges.featureIds, []);
});
test('AC-5 an unknown comparison is reported as unknown without failing', () => {
  for (const files of [null, undefined]) {
    const result = check(reviewedEarlier(files));
    assert.deepEqual(result.errors, []); assert.equal(result.unreviewedChanges.featureIds, null);
  }
});
test('AC-5 a full review of the final candidate reports nothing', () => {
  assert.equal('unreviewedChanges' in check(redesign('PP')), false);
});
const fixedLater = (reviewedChanges, last) => {
  const f = reviews(full(60, { sha: REVIEWED }), full(70, { sha: REVIEWED, outcome: 'F', failed: ['store'] }), last);
  f.ctx.reviewedChanges = reviewedChanges;
  return check(f);
};
test('AC-5 a fixes round removes only the features it reviewed', () => {
  const files = ['src/create/form.ts', 'src/settings/screen.ts'];
  const result = fixedLater({ [REVIEWED]: files }, fixes(80, ['store', 'create']));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.unreviewedChanges, { round: 2, sourceSha: REVIEWED, featureIds: ['settings'] });
});
test('AC-5 a feature changed again after its fixes round is reported', () => {
  const last = fixes(80, ['store', 'create'], { sha: FIX });
  const files = ['src/create/form.ts', 'src/settings/screen.ts'];
  assert.deepEqual(fixedLater({ [REVIEWED]: files, [FIX]: [] }, last).unreviewedChanges.featureIds, ['settings']);
  assert.deepEqual(fixedLater({ [REVIEWED]: files, [FIX]: ['src/create/form.ts'] }, last).unreviewedChanges.featureIds, ['create', 'settings']);
  assert.equal(fixedLater({ [REVIEWED]: files, [FIX]: null }, last).unreviewedChanges.featureIds, null);
});

const PLAN_PATH = 'docs/design/2026-10-14-example/test-plan.json';
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const encoded = value => { const text = JSON.stringify(value); return { encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') }; };
for (const [name, comparison, featureIds] of [
  ['a readable comparison', reply({ status: 'ahead', files: [{ filename: 'src/create/form.ts' }] }), ['create']],
  ['a missing commit', reply({ message: 'Not Found' }, 404), null], ['a denied comparison', reply({ message: 'denied' }, 403), null], ['a failed comparison', reply({ message: 'failed' }, 502), null],
]) {
  test(`AC-5 the Release verifier reports unreviewed changes from ${name}`, async () => {
    const { document } = reviewedEarlier([]);
    const fetchImpl = async url => {
      if (url.includes('/releases/tags/')) return reply({ id: 10 });
      if (url.includes('/releases/10/assets?')) return reply([{ id: 20, name: 'development-evidence.google-play.before-build.json', size: 10000 }]);
      if (url.endsWith('/releases/assets/20')) return reply(document);
      if (url.includes('/contents/docs/qa/feature-inventory.json?ref=')) return reply(encoded(inventory()));
      if (url.endsWith(`/compare/${APPROVED}...${SHA}`)) return reply({ status: 'ahead' });
      if (url.endsWith(`/contents/${PLAN_PATH}?ref=${APPROVED}`)) return reply(encoded(plan({ redesign: true, level: 'L3' })));
      if (url.endsWith(`/compare/v1.0.0...${SHA}`)) return reply({ status: 'ahead', files: [{ filename: 'src/settings/screen.ts' }] });
      if (url.endsWith(`/compare/${REVIEWED}...${SHA}`)) return comparison.clone();
      if (url.includes(`/git/trees/${REVIEWED}`)) return reply({ message: 'Not Found' }, 404);
      throw new Error(`Unexpected URL ${url}`);
    };
    const result = await verifyReleaseDevelopmentEvidence({ ...context(), tag: 'v1.0.0', token: 'fixture-token', fetchImpl });
    assert.equal(result.ok, true); assert.deepEqual(result.unreviewedChanges.featureIds, featureIds);
  });
}
test('AC-5 the CLI prints unreviewed changes and still passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'redesign-review-cli-'));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  const commit = (path, body) => { mkdirSync(join(dir, dirname(path)), { recursive: true }); writeFileSync(join(dir, path), body); git('add', '-A'); git('commit', '-qm', path); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q');
    commit('docs/qa/feature-inventory.json', JSON.stringify(inventory())); git('tag', 'v1.0.0');
    const approved = commit(PLAN_PATH, JSON.stringify(plan({ redesign: true, level: 'L3' })));
    const reviewed = commit('src/settings/screen.ts', 'reviewed');
    const candidate = commit('src/create/form.ts', 'after review');
    const now = Date.now(), at = minutes => new Date(now - minutes * 60000).toISOString();
    const document = evidence({ sourceSha: candidate, reviewRounds: roundsOf('PP').map((round, i) => ({ ...round, sourceSha: reviewed, plannedAt: at(60 - i * 10), startedAt: at(59 - i * 10), completedAt: at(55 - i * 10) })),
      runs: [run('dev-full', 'godot-editor', ALL_FEATURES, { executor: 'review-agent', sourceSha: candidate, plannedAt: at(5), startedAt: at(4), completedAt: at(3) })] });
    document.designs[0].approvedCommit = approved;
    const cli = () => {
      writeFileSync(join(dir, 'evidence.json'), JSON.stringify(document));
      return spawnSync(process.execPath, [join(process.cwd(), 'scripts/release/verify-development-evidence.mjs'), '--file', 'evidence.json', '--repo', 'seorilabs/example', '--sha', candidate,
        '--target', 'google-play', '--phase', 'before-build'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_ENV: '', GITHUB_OUTPUT: '' } });
    };
    const changed = cli();
    assert.equal(changed.status, 0, changed.stderr);
    assert.match(changed.stdout, new RegExp(`전체 검수 뒤 바뀌었지만 다시 보지 않은 기능\\(2회차 ${reviewed.slice(0, 7)} 이후\\): create\\n`, 'u'));
    document.reviewRounds.forEach(round => { round.sourceSha = 'f'.repeat(40); });
    const unknown = cli();
    assert.equal(unknown.status, 0, unknown.stderr); assert.match(unknown.stdout, /전체 검수 뒤 바뀌었지만 다시 보지 않은 기능\(2회차 fffffff 이후\): 확인하지 못함/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
