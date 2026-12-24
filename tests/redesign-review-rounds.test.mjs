// 설계 2026-12-24-evidence-gate-relief 1번·2번: UI 개편 검수의 통과 조건, 생략한 이전 회차, 검수 뒤 바뀐 화면.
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

// AC-1: 마지막 두 회차가 연속으로 통과했거나, 완료한 회차가 3회 이상이고 마지막이 통과했으면 끝난다.
for (const [outcomes, done] of [
  ['PP', true], ['FP', false], ['FFP', true], ['P', false], ['FBP', false],
  ['FPP', true], ['UPP', true], ['PFP', true], ['PBP', false], ['BP', false], ['BPP', true], ['FBPP', true], ['FbP', false], ['', false],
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
test('AC-1 blocked rounds do not use up the rounds that need no extra approval', () => {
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
  const extra = { additionalIterationApproval: approval(8) };
  assert.deepEqual(errorsOf(redesign('PP', { first: 7, changes: { ...extra, priorReviewReport: REPORT } })), []);
  assert.deepEqual(errorsOf(redesign('PP', { first: 7, changes: extra })), ['PRIOR_REVIEW_REPORT_REQUIRED']);
  assert.deepEqual(errorsOf(redesign('PP', { first: 7, changes: { priorReviewReport: REPORT } })), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
  assert.deepEqual(errorsOf(redesign('PP', { first: 7, changes: { priorReviewReport: REPORT, additionalIterationApproval: approval(8, minute(75)) } })), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
  assert.deepEqual(errorsOf(redesign('PP', { first: 7, changes: { priorReviewReport: REPORT, additionalIterationApproval: approval(7) } })), ['EXTRA_ROUND_APPROVAL_REQUIRED']);
});
test('AC-2 omitted rounds never count as completed', () => {
  assert.deepEqual(errorsOf(redesign('P', { first: 3, changes: { priorReviewReport: REPORT } })), ['UI_REVIEW_INCOMPLETE']);
});
test('AC-2 the earlier report must be a file under docs/qa/<design>/', () => {
  for (const priorReviewReport of ['https://example.com/report', 'docs/qa/report.md', 'docs/qa/../../secret.md', '']) {
    assert.ok(errorsOf(redesign('PP', { changes: { priorReviewReport } })).some(error => error.startsWith('EVIDENCE_SCHEMA /priorReviewReport')), priorReviewReport);
  }
});

// AC-2: 마지막 통과 회차 뒤 바뀐 화면은 알리기만 한다.
const reviewedEarlier = (files, changes = {}) => {
  const f = redesign('PP', { ctx: { reviewedChanges: { [REVIEWED]: files } }, changes });
  f.document.reviewRounds.forEach(round => { round.sourceSha = REVIEWED; });
  return f;
};
test('AC-2 screens changed after the last passing round are reported without failing', () => {
  const result = check(reviewedEarlier(['src/create/form.ts', 'docs/readme.md']));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.changedSinceReview, { round: 2, sourceSha: REVIEWED, featureIds: ['create'] });
  assert.deepEqual(check(reviewedEarlier([])).changedSinceReview.featureIds, []);
});
test('AC-2 an unknown comparison is reported as unknown without failing', () => {
  for (const files of [null, undefined]) {
    const result = check(reviewedEarlier(files));
    assert.deepEqual(result.errors, []); assert.equal(result.changedSinceReview.featureIds, null);
  }
});
test('AC-2 a review of the final candidate reports nothing', () => {
  assert.equal('changedSinceReview' in check(redesign('PP')), false);
});

const PLAN_PATH = 'docs/design/2026-10-14-example/test-plan.json';
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const encoded = value => { const text = JSON.stringify(value); return { encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') }; };
for (const [name, comparison, featureIds] of [
  ['a readable comparison', reply({ status: 'ahead', files: [{ filename: 'src/create/form.ts' }] }), ['create']],
  ['a missing commit', reply({ message: 'Not Found' }, 404), null], ['a denied comparison', reply({ message: 'denied' }, 403), null], ['a failed comparison', reply({ message: 'failed' }, 502), null],
]) {
  test(`AC-2 the Release verifier reports changed screens from ${name}`, async () => {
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
    assert.equal(result.ok, true); assert.deepEqual(result.changedSinceReview.featureIds, featureIds);
  });
}
test('AC-2 the CLI prints changed screens and still passes', () => {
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
    assert.match(changed.stdout, new RegExp(`검수 뒤 바뀐 화면\\(2회차 ${reviewed.slice(0, 7)} 이후\\): create\\n`, 'u'));
    document.reviewRounds.forEach(round => { round.sourceSha = 'f'.repeat(40); });
    const unknown = cli();
    assert.equal(unknown.status, 0, unknown.stderr); assert.match(unknown.stdout, /검수 뒤 바뀐 화면\(2회차 fffffff 이후\): 확인하지 못함/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
