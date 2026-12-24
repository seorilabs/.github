// 설계 2026-12-24-evidence-gate-relief 3번·4번·7번: 계획 한 줄 낮춤, 첫 출시 필수 범위, 비교할 수 없는 기준.
// 가상 데이터이며 실제 제품 검수 결과가 아니다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { computeFloor, mergeTestPlans, testPlanProblems, validInventory } from '../scripts/release/test-plan.mjs';
import { inventory as inventoryV1, plan } from './helpers/test-levels-fixture.mjs';

const KINDS = { purchase: 'payment', account: 'sign-in', ads: 'ads', haptics: 'other', legacy: undefined };
const PLATFORM = Object.keys(KINDS).sort();
const inventoryV2 = (features = PLATFORM) => ({
  schemaVersion: 2, e2e: { workflow: '.github/workflows/godot-checks.yml' },
  features: [
    { id: 'create', core: true, paths: ['src/create/**'] },
    ...features.map(id => ({ id, core: false, paths: [`src/${id}/**`], platformPaths: [`src/${id}/native/**`], ...(KINDS[id] ? { platformKind: KINDS[id] } : {}) })),
  ],
});
const line = rule => ({ rule, reason: '화면만 바꾸며 SDK 연결 코드는 그대로다' });
const named = (rule, featureId) => ({ ...line(rule), featureId });
function floorOf(plans, { files = [], inventory = inventoryV2(), baseline = inventoryV2(), target = 'google-play' } = {}) {
  const merged = mergeTestPlans(plans.map(changes => plan({ level: 'L3', changedFeatures: ['create'], ...changes })));
  return computeFloor({ merged, inventory, target, changes: { 'v1.0.0': files }, baselineInventories: { 'v1.0.0': baseline } })
    .deviceFloor.map(f => `${f.rule}:${f.featureId}`);
}
const platformRules = ids => ids.map(id => `platform:${id}`);
const firstRules = ids => ids.map(id => `platform-first:${id}`);

// AC-3: 한 줄 낮춤이 덮는 범위.
test('AC-3 one line covers every feature raised by a common platform path', () => {
  const files = ['export_presets.cfg'];
  assert.deepEqual(floorOf([{}], { files }), platformRules(PLATFORM));
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }], { files }), []);
  assert.deepEqual(floorOf([{ floorOverrides: [named('platform', 'ads')] }], { files }), platformRules(PLATFORM.filter(id => id !== 'ads')));
});
test('AC-3 one line covers the SDK paths of a feature the plan lists', () => {
  const options = { files: ['src/purchase/native/billing.gd'] };
  assert.deepEqual(floorOf([{ changedFeatures: ['purchase'] }], options), ['platform:purchase']);
  assert.deepEqual(floorOf([{ changedFeatures: ['purchase'], floorOverrides: [line('platform')] }], options), []);
});
test('AC-3 one line never covers the SDK paths of a feature the plan did not list', () => {
  for (const files of [['src/purchase/native/billing.gd'], ['src/purchase/native/billing.gd', 'export_presets.cfg']]) {
    assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }], { files }), ['platform:purchase']);
    assert.deepEqual(floorOf([{ floorOverrides: [line('platform'), named('platform', 'purchase')] }], { files }), []);
  }
});
test('AC-3 v1 foundation features follow the same rule', () => {
  const options = { inventory: inventoryV1(), baseline: null, files: ['src/purchase/billing.ts'] };
  assert.deepEqual(floorOf([{ changedFeatures: ['purchase', 'ads'] }], options), ['foundation:ads', 'foundation:purchase']);
  assert.deepEqual(floorOf([{ changedFeatures: ['purchase', 'ads'], floorOverrides: [line('foundation')] }], options), []);
  assert.deepEqual(floorOf([{ changedFeatures: ['create'], floorOverrides: [line('foundation')] }], options), ['foundation:purchase']);
  assert.deepEqual(floorOf([{ changedFeatures: ['create'], floorOverrides: [named('foundation', 'purchase')] }], options), []);
});
test('AC-3 every merged plan needs its own override', () => {
  const files = ['export_presets.cfg'];
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }, {}], { files }), platformRules(PLATFORM));
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }, { floorOverrides: [line('platform')] }], { files }), []);
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }, { floorOverrides: [named('platform', 'ads')] }], { files }), platformRules(PLATFORM.filter(id => id !== 'ads')));
});
test('AC-3 a merged plan that does not list the feature must name it to cover its own SDK paths', () => {
  const listed = { changedFeatures: ['purchase'], floorOverrides: [line('platform')] };
  const files = ['src/purchase/native/billing.gd'];
  assert.deepEqual(floorOf([listed, { floorOverrides: [line('platform')] }], { files }), ['platform:purchase']);
  assert.deepEqual(floorOf([listed, { floorOverrides: [named('platform', 'purchase')] }], { files }), []);
  assert.deepEqual(floorOf([listed, listed], { files }), []);
  const v1 = { inventory: inventoryV1(), baseline: null, files: ['src/purchase/billing.ts'] };
  const listedV1 = { changedFeatures: ['purchase'], floorOverrides: [line('foundation')] };
  assert.deepEqual(floorOf([listedV1, { floorOverrides: [line('foundation')] }], v1), ['foundation:purchase']);
  assert.deepEqual(floorOf([listedV1, { floorOverrides: [line('foundation')] }], { ...v1, files: [] }), []);
});
test('AC-3 a plan accepts one line per rule and rejects a repeated or mismatched line', () => {
  const check = (floorOverrides, inventory = inventoryV2()) => testPlanProblems(plan({ changedFeatures: ['create'], floorOverrides }), inventory);
  assert.deepEqual(check([line('platform'), named('platform', 'ads')]), []);
  assert.deepEqual(check([line('foundation')], inventoryV1()), []);
  assert.deepEqual(check([line('platform'), line('platform')]), ['duplicate-override']);
  assert.deepEqual(check([line('foundation')]), ['foundation-override-needs-inventory-v1']);
  assert.deepEqual(check([line('platform')], inventoryV1()), ['platform-override-needs-inventory-v2']);
  assert.ok(check([{ ...named('regression', 'ads') }]).some(problem => problem.startsWith('schema ')));
});

// AC-4: 첫 출시와 새 플랫폼 기능은 결제·로그인·광고와 분류하지 않은 기능만 면제할 수 없다.
const REQUIRED = PLATFORM.filter(id => id !== 'haptics');
test('AC-4 a first release can waive only the features classified as other', () => {
  const first = { baseline: null };
  assert.deepEqual(floorOf([first]), firstRules(PLATFORM));
  for (const floorOverrides of [[line('platform')], PLATFORM.map(id => named('platform', id))]) {
    assert.deepEqual(floorOf([{ ...first, floorOverrides }]), firstRules(REQUIRED));
  }
});
for (const id of PLATFORM) {
  test(`AC-4 a new platform feature of kind ${KINDS[id] ?? '(none)'} ${id === 'haptics' ? 'can' : 'cannot'} be waived`, () => {
    const options = { baseline: inventoryV2(PLATFORM.filter(other => other !== id)), files: [`src/${id}/native/a.gd`] };
    assert.deepEqual(floorOf([{ changedFeatures: [id] }], options), firstRules([id]));
    for (const floorOverrides of [[line('platform')], [named('platform', id)]]) {
      assert.deepEqual(floorOf([{ changedFeatures: [id], floorOverrides }], options), id === 'haptics' ? [] : firstRules([id]));
    }
  });
}
test('AC-4 a new other feature the plan did not list needs its own override', () => {
  const options = { baseline: inventoryV2(REQUIRED), files: ['src/haptics/native/a.gd'] };
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }], options), ['platform-first:haptics']);
  assert.deepEqual(floorOf([{ floorOverrides: [named('platform', 'haptics')] }], options), []);
});
test('AC-4 platformKind is an optional v2 field with four values', () => {
  const withKind = (inventory, platformKind) => { inventory.features[1].platformKind = platformKind; return inventory; };
  for (const kind of ['payment', 'sign-in', 'ads', 'other', undefined]) assert.equal(validInventory(withKind(inventoryV2(), kind)), true, String(kind));
  for (const kind of ['', 'login', null, 1]) assert.equal(validInventory(withKind(inventoryV2(), kind)), false, String(kind));
  assert.equal(validInventory(withKind(inventoryV1(), 'other')), false);
});

// AC-7: 기준 커밋을 읽을 수 없으면 하한을 비우지 않고, 한 줄 낮춤으로도 생략하지 못한다.
test('AC-7 an unreadable baseline raises every platform feature and one line cannot waive it', () => {
  assert.deepEqual(floorOf([{}], { files: null, baseline: null }), firstRules(PLATFORM));
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }], { files: null, baseline: null }), firstRules(PLATFORM));
  assert.deepEqual(floorOf([{ floorOverrides: [named('platform', 'haptics')] }], { files: null, baseline: null }), firstRules(REQUIRED));
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }], { files: null }), platformRules(PLATFORM));
});
test('AC-7 an unreadable baseline raises the core features when no feature has platform paths', () => {
  const inventory = inventoryV2([]);
  assert.deepEqual(floorOf([{ floorOverrides: [line('platform')] }], { files: null, inventory, baseline: null }), ['platform:create']);
});
test('AC-7 an unreadable baseline raises every v1 foundation feature', () => {
  const options = { files: null, inventory: inventoryV1(), baseline: null };
  assert.deepEqual(floorOf([{ floorOverrides: [line('foundation')] }], options), ['foundation:ads', 'foundation:purchase']);
  assert.deepEqual(floorOf([{ floorOverrides: [named('foundation', 'ads')] }], options), ['foundation:purchase']);
});
test('AC-7 markets without a device platform keep an empty device floor', () => {
  assert.deepEqual(floorOf([{}], { files: null, baseline: null, target: 'web' }), []);
});
