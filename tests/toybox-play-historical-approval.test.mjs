import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import * as coverage from '../scripts/release/historical-review-coverage.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fixture() {
  const historical = [
    { number: 1, sourceSha: 'a'.repeat(40), completedAt: '2026-12-09T12:41:24Z' },
    { number: 2, sourceSha: 'a'.repeat(40), completedAt: '2026-12-09T12:43:03Z' },
    { number: 3, sourceSha: 'b'.repeat(40), completedAt: '2026-12-09T13:51:49Z' },
    { number: 4, sourceSha: 'b'.repeat(40), plannedAt: '2026-12-09T13:51:59Z' },
    { number: 5 }, { number: 6 }, { number: 7 },
  ].map(round => ({ round, originalReportSha256: 'd'.repeat(64) }));
  const approval = { approverKind: 'human', maxRound: 5, approvedAt: '2026-12-09T13:46:19Z' };
  const sourceSha = 'c'.repeat(40);
  const releaseDesign = '2026-12-10-toybox-google-play';
  const document = {
    schemaVersion: 2, repository: 'seoleeapps/parcel-shift', target: 'google-play', sourceSha,
    designs: [{ id: releaseDesign, approvedCommit: sourceSha }],
    reviewHistoryRecovery: { attempts: [], completedRounds: historical },
    additionalIterationApprovals: [approval],
    reviewRounds: [8, 9, 10].map(number => ({ number, sourceSha,
      functional: { status: 'passed' }, ux: { status: 'passed' } })),
  };
  const context = { repository: document.repository, sourceSha, target: document.target,
    tag: 'v1.1.0', phase: 'before-release', playTrack: 'internal', playOperation: 'upload', now: '2026-12-10T04:00:00Z' };
  const receipt = { id: 'toybox-play-historical-approval', repository: document.repository, sourceSha, releaseDesign,
    target: 'google-play', tag: 'v1.1.0', approvedAt: '2026-12-10T02:00:50Z', expiresAt: '2026-12-17T02:00:50Z',
    historicalRound: 4, approvalMaxRound: 5, currentRounds: [8, 9, 10],
    historyDigest: hash({ history: historical.slice(0, 4), approval }),
  };
  return { document, context, receipt, historical, approval };
}

const read = ({ document, context, receipt, historical }) =>
  coverage.confirmHistoricalApproval?.(document, context, historical[3].round, receipt) ?? null;

test('the exact historical round uses its recorded pre-plan human approval at all Play release phases', () => {
  const f = fixture();
  const original = structuredClone(f.document);
  for (const phase of ['before-build', 'before-deploy', 'before-release']) {
    f.context.phase = phase;
    assert.equal(read(f), f.receipt.id);
  }
  assert.deepEqual(f.document, original);
});

for (const [reason, scenario] of [
  ['a different repository', f => { f.context.repository = 'seoleeapps/other'; }],
  ['a different release candidate', f => { f.context.sourceSha = 'f'.repeat(40); }],
  ['an altered design', f => { f.document.designs[0].id = 'other'; }],
  ['an old tag', f => { f.context.tag = 'v1.0.0'; }],
  ['a different market', f => { f.context.target = f.document.target = 'app-store'; }],
  ['no tag', f => { delete f.context.tag; }],
  ['a direct production upload', f => { f.context.phase = 'before-deploy'; f.context.playTrack = 'production'; }],
  ['a phase outside the release workflow', f => { f.context.phase = 'audit'; }],
  ['approval still pending', f => { f.context.now = '2026-12-10T02:00:49Z'; }],
  ['the receipt has expired', f => { f.context.now = f.receipt.expiresAt; }],
  ['historical evidence altered', f => { f.historical[3].originalReportSha256 = 'e'.repeat(64); }],
  ['a different candidate for historical round four', f => {
    f.historical[3].round.sourceSha = 'f'.repeat(40);
    f.receipt.historyDigest = hash({ history: f.historical.slice(0, 4), approval: f.approval });
  }],
  ['the approval was recorded after the plan', f => {
    f.approval.approvedAt = '2026-12-09T13:52:00Z';
    f.receipt.historyDigest = hash({ history: f.historical.slice(0, 4), approval: f.approval });
  }],
  ['an omitted historical round', f => { f.document.reviewHistoryRecovery.completedRounds.pop(); }],
  ['a new round is missing', f => { f.document.reviewRounds.pop(); }],
  ['the candidate failed a new round', f => { f.document.reviewRounds[1].ux.status = 'failed'; }],
  ['a new round used a different candidate', f => { f.document.reviewRounds[1].sourceSha = 'f'.repeat(40); }],
]) {
  test(`keeps the chronology failure for ${reason}`, () => {
    const f = fixture();
    scenario(f);
    assert.equal(read(f), null);
  });
}

test('does not correct any other historical or current round', () => {
  const f = fixture();
  assert.equal(coverage.confirmHistoricalApproval?.(f.document, f.context, f.historical[4].round, f.receipt) ?? null, null);
  assert.equal(coverage.confirmHistoricalApproval?.(f.document, f.context, f.document.reviewRounds[0], f.receipt) ?? null, null);
});
