import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDevelopmentEvidence } from '../scripts/release/verify-development-evidence.mjs';
import { DESIGN, context, evidence, inventory, plan, run } from './helpers/test-levels-fixture.mjs';

// 영향 없는 기반 기능은 실제로 통과한 기준 SHA의 근거를 이어받는다(30일, 경로 자동 판정).
const BASE = 'e'.repeat(40);
function carryForwardCase() {
  const featureInventory = inventory();
  featureInventory.features.find(f => f.id === 'purchase').paths.push('android/app/build.gradle');
  const document = evidence({
    runs: [run('dev-full', 'godot-editor', ['create', 'settings', 'store', 'ads'], { executor: 'review-agent' })],
    carriedForward: [{ featureId: 'purchase', baselineSha: BASE, verifiedAt: '2026-10-01T00:00:00Z', evidence: ['https://example.com/device-purchase'] }],
  });
  const ctx = context({ featureInventory, plans: { [DESIGN]: { approved: true, plan: plan({ level: 'L3' }) } },
    baselines: { [BASE]: { changedFiles: ['src/create/form.ts', 'docs/qa/feature-inventory.json'], inventory: structuredClone(featureInventory) } } });
  return { document, ctx, base: ctx.baselines[BASE], purchase: source => source.features.find(f => f.id === 'purchase') };
}
const errorsOf = ({ document, ctx }) => validateDevelopmentEvidence(document, ctx).errors;

test('an unaffected foundation feature is carried forward instead of rerun', () => {
  assert.deepEqual(errorsOf(carryForwardCase()), []);
});
test('a foundation feature without a carried-forward record must run', () => {
  const f = carryForwardCase(); delete f.document.carriedForward;
  assert.ok(errorsOf(f).includes('RUN_COVERAGE dev purchase'));
});
for (const file of ['src/purchase/billing.ts', 'src/purchase/.env', 'android/app/build.gradle']) {
  test(`a change to ${file} makes the foundation feature run again`, () => {
    const f = carryForwardCase(); f.base.changedFiles.push(file);
    assert.ok(errorsOf(f).includes('CARRY_FORWARD_AFFECTED purchase'));
  });
}
test('a product feature cannot be carried forward', () => {
  const f = carryForwardCase(); f.document.carriedForward[0].featureId = 'settings';
  assert.ok(errorsOf(f).includes('CARRY_FORWARD_NOT_FOUNDATION settings'));
});
test('a foundation feature must declare the paths that decide its impact', () => {
  const f = carryForwardCase(); delete f.purchase(f.ctx.featureInventory).paths;
  assert.ok(errorsOf(f).includes('SOURCE_FEATURE_INVENTORY_REQUIRED'));
});
test('carried-forward evidence stays valid for thirty days from the actual run', () => {
  for (const [verifiedAt, expired] of [['2026-09-14T06:00:00Z', false], ['2026-09-14T05:59:00Z', true], ['2026-10-15T00:00:00Z', true]]) {
    const f = carryForwardCase(); f.document.carriedForward[0].verifiedAt = verifiedAt;
    assert.equal(errorsOf(f).includes('CARRY_FORWARD_EXPIRED purchase'), expired, verifiedAt);
  }
});
for (const [name, change] of [['missing comparison', f => { delete f.ctx.baselines[BASE]; }], ['unknown comparison', f => { f.base.changedFiles = null; }]]) {
  test(`${name} makes the foundation feature run again`, () => {
    const f = carryForwardCase(); change(f);
    assert.ok(errorsOf(f).includes('CARRY_FORWARD_DIFF_UNAVAILABLE purchase'));
  });
}
for (const [name, change] of [['narrowed paths', p => { p.paths = ['src/purchase/**', 'src/legacy/**']; }], ['no foundation flag', p => { delete p.foundation; }], ['malformed paths', p => { delete p.paths; }]]) {
  test(`baseline inventory with ${name} makes the feature run again`, () => {
    const f = carryForwardCase(); change(f.purchase(f.base.inventory));
    assert.ok(errorsOf(f).includes('CARRY_FORWARD_INVENTORY_CHANGED purchase'));
  });
}
test('reordered paths are the same feature definition', () => {
  const f = carryForwardCase(); f.purchase(f.base.inventory).paths.reverse();
  assert.deepEqual(errorsOf(f), []);
});
test('the same feature cannot be carried forward twice', () => {
  const f = carryForwardCase(); f.document.carriedForward.push({ ...f.document.carriedForward[0] });
  assert.ok(errorsOf(f).includes('DUPLICATE carried-forward'));
});
