import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyHistoricalReviewCoverage } from '../scripts/release/historical-review-coverage.mjs';
import { policy } from '../scripts/release/test-plan.mjs';

const hash = document => createHash('sha256').update(JSON.stringify(document)).digest('hex');
const errors = ['FEATURE_COVERAGE ux-1', 'FEATURE_COVERAGE functional-4', 'FEATURE_COVERAGE ux-4'];
function fixture() {
  const sourceSha = 'a'.repeat(40);
  const document = { schemaVersion: 2, repository: 'seorilabs/test-coverage', sourceSha, target: 'google-play',
    reviewRounds: Array.from({ length: 6 }, (_, i) => ({ number: i + 1, sourceSha,
      functional: { status: 'passed' }, ux: { status: 'passed' } })) };
  document.reviewRounds[0].ux = { status: 'failed', resolutionEvidence: 'https://example.com/current-check' };
  document.reviewRounds[3].functional = { status: 'blocked', resolutionEvidence: 'https://example.com/current-check' };
  document.reviewRounds[3].ux = { status: 'failed', resolutionEvidence: 'https://example.com/current-check' };
  const context = { repository: document.repository, sourceSha, target: document.target, phase: 'before-build',
    tag: 'v1.9.0', now: '2026-10-19T07:00:00Z' };
  const original = { ok: false, errors: [...errors], level: 'L3', completedAt: '2026-10-19T06:30:00Z' };
  const grant = { schemaVersion: 1, id: 'test-approved-history', repository: document.repository, sourceSha,
    googlePlayUpload: { track: 'internal', operation: 'upload' },
    phases: ['before-build', 'before-deploy', 'before-release'], tags: ['development-evidence', 'v1.9.0'],
    latestRound: 6, approvedAt: '2026-10-19T06:45:00Z', expiresAt: '2026-10-20T06:45:00Z',
    errors: [...errors], evidenceHashes: { 'google-play': hash(document) } };
  return { document, context, original, grant };
}
const apply = f => applyHistoricalReviewCoverage(f.document, f.context, f.original, [f.grant]);

test('before-deploy permits only the approved internal Play upload', () => {
  const f = fixture();
  Object.assign(f.context, { phase: 'before-deploy', playTrack: 'internal', playOperation: 'upload' });
  assert.equal(apply(f).decisionStatus, 'human_exception');
});

for (const [name, track, operation, grantChange] of [
  ['production upload', 'production', 'upload'],
  ['alpha upload', 'alpha', 'upload'],
  ['beta upload', 'beta', 'upload'],
  ['custom track upload', 'closed-test', 'upload'],
  ['missing track', undefined, 'upload'],
  ['missing operation', 'internal', undefined],
  ['internal promotion', 'internal', 'promote'],
  ['beta promotion', 'beta', 'promote'],
  ['production promotion', 'production', 'promote'],
  ['grant widened to production', 'production', 'upload', { track: 'production', operation: 'upload' }],
  ['grant widened to promotion', 'internal', 'promote', { track: 'internal', operation: 'promote' }],
  ['missing upload grant', 'internal', 'upload', null],
]) {
  test(`before-deploy retains historical failures for ${name}`, () => {
    const f = fixture();
    Object.assign(f.context, { phase: 'before-deploy', playTrack: track, playOperation: operation });
    if (grantChange !== undefined) f.grant.googlePlayUpload = grantChange;
    assert.strictEqual(apply(f), f.original);
  });
}

test('ordinary passing evidence is unchanged for production and promotion', () => {
  for (const playOperation of ['upload', 'promote']) {
    const f = fixture(); f.original = { ok: true, errors: [] };
    Object.assign(f.context, { phase: 'before-deploy', playTrack: 'production', playOperation });
    assert.strictEqual(apply(f), f.original);
  }
});

test('an approved exact historical failure yields human_exception and retains the failed original', () => {
  const f = fixture(), before = structuredClone(f);
  const result = apply(f);
  assert.equal(result.ok, true);
  assert.equal(result.decisionStatus, 'human_exception');
  assert.equal(result.exceptionId, f.grant.id);
  assert.deepEqual(result.waivedErrors, errors);
  assert.deepEqual(result.originalVerdict, f.original);
  assert.equal(result.originalVerdict.ok, false);
  assert.deepEqual(f, before);
});

test('formatting does not change the digest, while content and key order do', () => {
  const f = fixture();
  f.document = JSON.parse(JSON.stringify(f.document, null, 2));
  assert.equal(apply(f).ok, true);
  f.document.reviewRounds[0].ux.resolutionEvidence += '/changed';
  assert.equal(apply(f).ok, false);
  const reordered = fixture();
  reordered.document = Object.fromEntries(Object.entries(reordered.document).reverse());
  assert.equal(apply(reordered).ok, false);
});

for (const [name, mutate] of [
  ['other repository', f => { f.context.repository = 'seorilabs/other'; }],
  ['other candidate', f => { f.context.sourceSha = 'b'.repeat(40); }],
  ['other market', f => { f.context.target = 'app-store'; }],
  ['document market mismatch', f => { f.document.target = 'app-store'; }],
  ['other tag', f => { f.context.tag = 'v1.9.1'; }],
  ['other phase', f => { f.context.phase = 'after-release'; }],
  ['public release even if a grant lists it', f => { f.context.phase = 'before-release'; }],
  ['web deployment even with a matching grant', f => {
    f.context.phase = 'before-deploy'; f.context.target = f.document.target = 'web';
    f.grant.evidenceHashes.web = hash(f.document);
  }],
  ['service deployment even with a matching grant', f => {
    f.context.phase = 'before-deploy'; f.context.target = f.document.target = 'service';
    f.grant.evidenceHashes.service = hash(f.document);
  }],
  ['before approval', f => { f.context.now = '2026-10-19T06:44:59Z'; }],
  ['at expiry', f => { f.context.now = f.grant.expiresAt; }],
  ['past expiry', f => { f.context.now = '2026-10-21T00:00:00Z'; }],
  ['invalid current time', f => { f.context.now = 'invalid'; }],
  ['approval window over 168 hours', f => { f.grant.expiresAt = '2026-10-27T00:00:00Z'; }],
  ['invalid expiry', f => { f.grant.expiresAt = 'invalid'; }],
  ['non-array phases', f => { f.grant.phases = 'before-build'; }],
  ['missing tags', f => { delete f.grant.tags; }],
  ['wrong review grant', f => { f.grant.latestRound = 5; }],
  ['duplicate permitted errors', f => { f.grant.errors[2] = f.grant.errors[1]; }],
  ['L1 instead of L3', f => { f.original.level = 'L1'; }],
  ['CI failure', f => { f.original.errors.push('CI_RUN_UNVERIFIED ci'); }],
  ['expired run', f => { f.original.errors.push('RUN_EXPIRED ci'); }],
  ['release scope failure', f => { f.original.errors.push('RELEASE_NOT_AUTHORIZED until test-track'); }],
  ['SDK floor failure', f => { f.original.errors.push('TEST_LEVEL_BELOW_FLOOR platform purchase ios'); }],
  ['schema error', f => { f.original.errors.push('EVIDENCE_SCHEMA /'); }],
]) {
  test(`does not grant an exception for ${name}`, () => {
    const f = fixture(); mutate(f);
    assert.strictEqual(apply(f), f.original);
    assert.equal(f.original.ok, false);
  });
}

for (const [name, mutate] of [
  ['failed latest functional review', f => { f.document.reviewRounds[5].functional.status = 'failed'; }],
  ['failed latest UX review', f => { f.document.reviewRounds[5].ux.status = 'failed'; }],
  ['latest review on another candidate', f => { f.document.reviewRounds[5].sourceSha = 'b'.repeat(40); }],
  ['unresolved historical finding', f => { delete f.document.reviewRounds[0].ux.resolutionEvidence; }],
  ['empty historical resolution', f => { f.document.reviewRounds[0].ux.resolutionEvidence = ' '; }],
  ['passed historical aspect', f => { f.document.reviewRounds[0].ux.status = 'passed'; }],
  ['missing historical round', f => { f.document.reviewRounds.splice(0, 1); }],
  ['v1 document', f => { f.document.schemaVersion = 1; }],
]) {
  test(`even a matching digest cannot excuse ${name}`, () => {
    const f = fixture(); mutate(f); f.grant.evidenceHashes[f.context.target] = hash(f.document);
    assert.strictEqual(apply(f), f.original);
  });
}

test('current-round coverage and non-coverage failures cannot become grant errors', () => {
  for (const error of ['FEATURE_COVERAGE ux-6', 'RUN_EXPIRED ci', 'CI_RUN_UNVERIFIED ci']) {
    const f = fixture(); f.grant.errors = [error]; f.original.errors = [error];
    assert.strictEqual(apply(f), f.original);
  }
});

test('absent, revoked or ambiguous grants retain the original failure', () => {
  const f = fixture();
  for (const registry of [[], [null], [f.grant, structuredClone(f.grant)]]) {
    assert.strictEqual(applyHistoricalReviewCoverage(f.document, f.context, f.original, registry), f.original);
  }
});

test('normal successful evidence is unchanged and a pre-tag file check remains possible', () => {
  const f = fixture(); f.original = { ok: true, errors: [] };
  assert.strictEqual(apply(f), f.original);
  const preflight = fixture(); delete preflight.context.tag;
  assert.equal(apply(preflight).decisionStatus, 'human_exception');
  preflight.context.tag = 'development-evidence';
  assert.equal(apply(preflight).decisionStatus, 'human_exception');
});

test('the Lizard Tycoon grant is limited to the approved candidate and three actual evidence hashes', () => {
  assert.deepEqual(policy.historicalReviewCoverage.grantRegistry, [
    'contracts/historical-review-coverage/lizard-tycoon-1.9.0.json',
    'contracts/historical-review-coverage/toybox-dispatch-1.0.0-android-build.json',
  ]);
  const grant = JSON.parse(readFileSync(new URL('../contracts/historical-review-coverage/lizard-tycoon-1.9.0.json', import.meta.url)));
  assert.equal(grant.repository, 'seorilabs/lizard-tycoon');
  assert.equal(grant.sourceSha, '055aae4422610e279417f3f3a7d2b9007cb1754d');
  assert.equal(grant.latestRound, 6);
  assert.deepEqual(grant.errors, errors);
  assert.deepEqual(grant.tags, ['development-evidence', 'v1.9.0']);
  assert.deepEqual(grant.phases, ['before-build', 'before-deploy']);
  assert.deepEqual(grant.googlePlayUpload, { track: 'internal', operation: 'upload' });
  assert.deepEqual(Object.keys(grant.evidenceHashes).sort(), ['app-store', 'apps-in-toss', 'google-play']);
  for (const hash of Object.values(grant.evidenceHashes)) assert.match(hash, /^[a-f0-9]{64}$/u);
  assert.ok(Date.parse(grant.expiresAt) - Date.parse(grant.approvedAt) <= 168 * 3600000);
  assert.equal(grant.expiresAt, '2026-10-26T03:59:05Z');
  assert.match(grant.approvalEvidence, /^https:\/\/github\.com\/seorilabs\/lizard-tycoon\/issues\/805#issuecomment-/u);
});

function priorCandidateFixture() {
  const f = fixture();
  const { document, context, original, grant } = f;
  const lastPriorCandidate = {
    number: 2, sourceSha: 'b'.repeat(40), completedAt: '2026-10-19T06:00:00Z',
  };
  const originalThird = {
    number: 3, sourceSha: 'c'.repeat(40), completedAt: '2026-10-19T06:20:00Z',
  };
  const pastRound = {
    number: 4, sourceSha: originalThird.sourceSha, plannedAt: '2026-10-19T06:21:00Z',
  };
  document.reviewHistoryRecovery = {
    completedRounds: [lastPriorCandidate, originalThird, pastRound].map(round => ({ round })),
  };
  document.additionalIterationApprovals = [{
    approverKind: 'human', maxRound: 5, approvedAt: '2026-10-19T06:10:00Z',
  }];
  context.tag = 'v1.0.0';
  original.errors = ['EXTRA_ROUND_APPROVAL_REQUIRED'];
  Object.assign(grant, {
    priorCandidateApprovalRound: 4, phases: ['before-build'], tags: ['v1.0.0'],
    errors: [...original.errors], evidenceHashes: { 'google-play': hash(document) },
  });
  return f;
}

test('approved prior-candidate review timing permits exact Android artifact generation only', () => {
  const f = priorCandidateFixture();
  const before = structuredClone(f);
  const result = apply(f);
  assert.equal(result.decisionStatus, 'human_exception');
  assert.deepEqual(result.originalVerdict, f.original);
  assert.deepEqual(f, before);
});

for (const [name, mutate] of [
  ['missing tag', f => { delete f.context.tag; }],
  ['other tag', f => { f.context.tag = 'v1.0.1'; }],
  ['before-deploy', f => {
    Object.assign(f.context, { phase: 'before-deploy', playTrack: 'internal', playOperation: 'upload' });
    f.grant.phases.push('before-deploy');
  }],
  ['before-release', f => { f.context.phase = 'before-release'; }],
  ['App Store', f => { f.context.target = f.document.target = 'app-store'; }],
  ['stale grant', f => { f.context.now = f.grant.expiresAt; }],
  ['additional errors', f => { f.original.errors.push('CI_RUN_UNVERIFIED ci'); }],
  ['uncovered history', f => { f.grant.priorCandidateApprovalRound = 5; }],
  ['approval before previous candidate completed', f => {
    f.document.additionalIterationApprovals[0].approvedAt = '2026-10-19T05:59:59Z';
  }],
  ['approval after fourth round planned', f => {
    f.document.additionalIterationApprovals[0].approvedAt = '2026-10-19T06:22:00Z';
  }],
  ['approval capped at round three', f => { f.document.additionalIterationApprovals[0].maxRound = 3; }],
  ['approval by agent', f => { f.document.additionalIterationApprovals[0].approverKind = 'agent'; }],
  ['missing immediately preceding candidate round', f => {
    f.document.reviewHistoryRecovery.completedRounds.shift();
  }],
  ['affected round was on a different candidate than the cutoff round', f => {
    f.document.reviewHistoryRecovery.completedRounds.at(-1).round.sourceSha = 'd'.repeat(40);
  }],
  ['no prior candidate change', f => {
    const [earlier, , affected] = f.document.reviewHistoryRecovery.completedRounds;
    earlier.round.sourceSha = affected.round.sourceSha;
  }],
]) {
  test(`prior-candidate approval leaves the original failure for ${name}`, () => {
    const f = priorCandidateFixture();
    mutate(f);
    f.grant.evidenceHashes = { [f.context.target]: hash(f.document) };
    assert.strictEqual(apply(f), f.original);
  });
}

test('a changed approval document cannot use the previously reviewed grant digest', () => {
  const f = priorCandidateFixture();
  f.document.additionalIterationApprovals[0].approvedAt = '2026-10-19T06:11:00Z';
  assert.strictEqual(apply(f), f.original);
});


test('the Toybox Dispatch grant cannot authorize actions beyond a single Android build candidate', () => {
  const grant = JSON.parse(readFileSync(new URL('../contracts/historical-review-coverage/toybox-dispatch-1.0.0-android-build.json', import.meta.url)));
  assert.equal(grant.repository, 'seoleeapps/parcel-shift');
  assert.equal(grant.sourceSha, '04a9d3776d56fd11d6d93025f09b233b9ded2ed3');
  assert.equal(grant.latestRound, 7);
  assert.equal(grant.priorCandidateApprovalRound, 4);
  assert.deepEqual(grant.errors, ['EXTRA_ROUND_APPROVAL_REQUIRED']);
  assert.deepEqual(grant.tags, ['v1.0.0']);
  assert.deepEqual(grant.phases, ['before-build']);
  assert.deepEqual(Object.keys(grant.evidenceHashes), ['google-play']);
  assert.match(grant.evidenceHashes['google-play'], /^[a-f0-9]{64}$/u);
  assert.equal(grant.googlePlayUpload, undefined);
  assert.equal(Date.parse(grant.expiresAt) - Date.parse(grant.approvedAt), 24 * 3600000);
});
