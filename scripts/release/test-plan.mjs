// 승인된 테스트 계획(docs/design/<id>/test-plan.json)과 바뀐 파일로 실행해야 할 범위를 계산한다.
// 같은 입력이면 항상 같은 결과를 낸다. 앱 소스를 실행하지 않고 경로 이름만 본다.
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse } from 'yaml';

export const policy = parse(readFileSync(new URL('../../contracts/development-workflow.yaml', import.meta.url), 'utf8'));
const checkPlanSchema = new Ajv2020({ allErrors: true }).compile(JSON.parse(readFileSync(new URL('../../contracts/test-plan.schema.json', import.meta.url), 'utf8')));

const LEVELS = ['L1', 'L2', 'L3'];
const UNTIL = policy.release.until;
export const RELEASE_ONLY_TARGETS = ['web', 'service'];
export const DEVICE_ENVIRONMENTS = ['android', 'ios'];
export const highestLevel = levels => LEVELS[Math.max(0, ...levels.map(level => LEVELS.indexOf(level)))];
export const environmentOf = kind => Object.entries(policy.testLevels.environmentKinds).find(([, kinds]) => kinds.includes(kind))?.[0];
export const marketPlatforms = target => policy.testLevels.marketPlatforms[target] ?? [];

// glob의 **는 점으로 시작하는 파일을 건너뛴다. 양쪽의 선행 점을 지운 비교도 하여 놓치지 않는다(오탐은 재실행일 뿐이다).
const undotted = value => value.replace(/(^|\/)\./gu, '$1');
export const touches = (file, pattern) => posix.matchesGlob(file, pattern) || posix.matchesGlob(undotted(file), undotted(pattern));
const globs = value => Array.isArray(value) && value.length > 0 && value.every(p => typeof p === 'string' && p.trim());
const NATIVE_MARKETS = Object.keys(policy.testLevels.marketPlatforms).filter(target => marketPlatforms(target).length > 0);
const validPlatformPaths = value => {
  if (value.platformPathsByMarket === undefined) return value.platformPaths === undefined || globs(value.platformPaths);
  const mapping = value.platformPathsByMarket;
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)
    || Object.keys(mapping).length !== NATIVE_MARKETS.length
    || !NATIVE_MARKETS.every(target => Object.hasOwn(mapping, target)
      && Array.isArray(mapping[target]) && (mapping[target].length === 0 || globs(mapping[target])))) return false;
  const union = new Set(Object.values(mapping).flat());
  return Array.isArray(value.platformPaths)
    && (value.platformPaths.length === 0 || globs(value.platformPaths))
    && union.size === new Set(value.platformPaths).size
    && value.platformPaths.every(path => union.has(path));
};
const platformPathsFor = (value, target) => value?.platformPathsByMarket === undefined
  ? value?.platformPaths ?? [] : value.platformPathsByMarket[target] ?? [];

// 기능 목록 schemaVersion 1: 모든 기능에 선택 paths, 기반 기능은 paths 필수, 최상위 선택 regressionPaths. 기반 기능 paths가 실기기 하한을 만든다.
// 선택 runtimeKind(ui/service)는 mixed 제품의 기능별 실행을 구분한다. 기존 ui/service 제품의 실행 규칙은 유지한다.
// schemaVersion 2(headless E2E 틀이 있는 게임): 실기기 하한은 기능·최상위 platformPaths만 만들고, e2e.workflow가 필수다.
// v1에서 선택 e2e.workflow는 실제 화면이나 서비스 API를 끝까지 실행하는 CI가 있을 때만 적으며, 그 실행을 v2와 같은 조건으로 인정한다.
// v2 플랫폼 기능의 선택 platformKind는 첫 출시·새 플랫폼 기능 하한을 계획에서 낮출 수 있는지 정한다. 값이 없으면 낮출 수 없다.
const PLATFORM_KINDS = policy.floors.platformKinds;
const E2E_WORKFLOW = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/u;
const validFeature = (f, version) => typeof f?.id === 'string' && f.id.trim() && typeof f.core === 'boolean'
  && (f.runtimeKind === undefined || ['ui', 'service'].includes(f.runtimeKind))
  && (f.foundation === undefined || typeof f.foundation === 'boolean')
  && (f.paths === undefined || globs(f.paths))
  && (f.foundation !== true || globs(f.paths))
  && (version === 2 ? validPlatformPaths(f) && (f.platformKind === undefined || Object.hasOwn(PLATFORM_KINDS, f.platformKind))
    : f.platformPaths === undefined && f.platformPathsByMarket === undefined && f.platformKind === undefined);
const validE2e = e2e => E2E_WORKFLOW.test(e2e?.workflow ?? '') && (e2e.command === undefined || (typeof e2e.command === 'string' && Boolean(e2e.command.trim())));
const validVersionFields = inventory => inventory.schemaVersion === 2
  ? validE2e(inventory.e2e) && validPlatformPaths(inventory)
  : (inventory.e2e === undefined || validE2e(inventory.e2e)) && inventory.platformPaths === undefined && inventory.platformPathsByMarket === undefined;
export const validInventory = inventory => [1, 2].includes(inventory?.schemaVersion) && Array.isArray(inventory.features) && inventory.features.length > 0
  && inventory.features.every(f => validFeature(f, inventory.schemaVersion)) && new Set(inventory.features.map(f => f.id)).size === inventory.features.length
  && (inventory.regressionPaths === undefined || globs(inventory.regressionPaths)) && validVersionFields(inventory);

export function testPlanProblems(plan, inventory) {
  if (!checkPlanSchema(plan)) return [...new Set(checkPlanSchema.errors.map(e => `schema ${e.instancePath || '/'} ${e.keyword}`))];
  const problems = [];
  const devices = plan.environments.filter(env => DEVICE_ENVIRONMENTS.includes(env));
  if (plan.level === 'L1' && (plan.environments.length !== 1 || plan.environments[0] !== 'dev')) problems.push('L1-runs-dev-only');
  if (plan.level === 'L2' && devices.length === 0) problems.push('L2-needs-device');
  if (plan.foundationRerun && plan.level !== 'L3') problems.push('foundationRerun-needs-L3');
  if (plan.redesign && plan.level !== 'L3') problems.push('redesign-needs-L3');
  if (plan.baseline === null && plan.level !== 'L3') problems.push('first-release-needs-L3');
  if (plan.baseline === null && plan.floorOverrides.some(o => o.rule === 'regression')) problems.push('first-release-regression-not-overridable');
  const features = new Map((inventory?.features ?? []).map(f => [f.id, f]));
  for (const id of plan.changedFeatures) if (!features.has(id)) problems.push(`unknown-feature ${id}`);
  const keys = plan.floorOverrides.map(o => `${o.rule}:${o.featureId ?? ''}`);
  if (new Set(keys).size !== keys.length) problems.push('duplicate-override');
  const platformInventory = inventory?.schemaVersion === 2;
  for (const o of plan.floorOverrides) {
    if (o.rule === 'foundation' && platformInventory) problems.push('foundation-override-needs-inventory-v1');
    else if (o.rule === 'foundation' && o.featureId !== undefined && features.get(o.featureId)?.foundation !== true) problems.push(`override-not-foundation ${o.featureId}`);
    if (o.rule === 'platform' && !platformInventory) problems.push('platform-override-needs-inventory-v2');
    else if (o.rule === 'platform' && o.featureId !== undefined && !features.has(o.featureId)) problems.push(`override-unknown-feature ${o.featureId}`);
  }
  const native = plan.platformValidation ?? [];
  const nativeKeys = native.map(v => `${v.target}:${v.featureId}`);
  if (new Set(nativeKeys).size !== nativeKeys.length) problems.push('duplicate-platform-validation');
  for (const item of native) {
    if (!platformInventory) problems.push('platform-validation-needs-inventory-v2');
    if (!platformPathsFor(features.get(item.featureId), item.target).length) problems.push(`platform-validation-not-native ${item.featureId}`);
    if (!(plan.release?.markets ?? []).includes(item.target)) problems.push(`platform-validation-market-not-planned ${item.target}`);
    if (!plan.environments.includes('dev')) problems.push('platform-validation-needs-dev');
  }
  return [...new Set(problems)];
}

// 한 후보에 묶인 승인 계획은 가장 높은 등급, 기능·환경·마켓 합집합, 가장 이른 끝 지점으로 합친다.
// 하나라도 release: null이면 마켓 작업은 허용하지 않는다. 개발 환경 검사와 PR 병합 범위만 남는다.
// 하한 낮춤은 묶인 모든 계획이 각자 낮췄을 때만 인정한다. 한 설계의 사유가 다른 설계의 변경까지 덮지 않게 계획별로 남긴다.
export function mergeTestPlans(plans) {
  const releaseAllowed = plans.length > 0 && plans.every(p => p.release !== null);
  const union = values => [...new Set(values)].sort();
  const everyPlan = predicate => plans.length > 0 && plans.every(predicate);
  const overridesOf = (p, rule) => {
    const ids = p.floorOverrides.filter(o => o.rule === rule).map(o => o.featureId);
    return { everyFeature: ids.includes(undefined), featureIds: ids.filter(id => id !== undefined) };
  };
  const nativeKeys = union(plans.flatMap(p => (p.platformValidation ?? []).map(v => `${v.target}:${v.featureId}`)));
  const platformValidation = nativeKeys.flatMap(key => {
    const entries = plans.map(p => (p.platformValidation ?? []).find(v => `${v.target}:${v.featureId}` === key));
    return entries.every(Boolean) && entries.every(v => v.configurationFingerprint === entries[0].configurationFingerprint)
      ? [{...entries[0], checks: union(entries.flatMap(v => v.checks))}] : [];
  });
  return {
    level: highestLevel(plans.map(p => p.level)),
    baselines: [...new Set(plans.map(p => p.baseline))].sort(),
    changedFeatures: union(plans.flatMap(p => p.changedFeatures)),
    environments: union(plans.flatMap(p => p.environments)),
    redesign: plans.some(p => p.redesign),
    foundationRerun: plans.some(p => p.foundationRerun),
    deviceOverrides: plans.map(p => ({ changedFeatures: p.changedFeatures, foundation: overridesOf(p, 'foundation'), platform: overridesOf(p, 'platform') })),
    platformValidation,
    regressionOverride: everyPlan(p => p.floorOverrides.some(o => o.rule === 'regression')),
    releaseAllowed,
    markets: releaseAllowed ? union(plans.flatMap(p => p.release.markets)) : [],
    until: releaseAllowed ? UNTIL[Math.min(...plans.map(p => UNTIL.indexOf(p.release.until ?? policy.release.defaultUntil)))] : null,
    // Play 단계적 출시 비율. 생략은 완전 출시(1)이며 묶인 계획 중 가장 작은 비율까지만 승인된 것으로 본다.
    rollout: releaseAllowed ? Math.min(...plans.map(p => p.release.rollout ?? 1)) : null,
  };
}

// 기능을 지정하지 않은 한 줄 낮춤은 승인한 사람이 볼 수 있던 변경만 덮는다. 기능 자신의 경로가 바뀌었는데(ownPathChanged) 그 계획에
// 적혀 있지 않거나 기준 커밋을 읽을 수 없으면(unknown) 그 기능을 지정한 낮춤이 필요하다. 묶인 다른 계획에 적힌 것으로는 대신하지 못한다.
const waived = (merged, rule, featureId, { ownPathChanged, unknown }) => merged.deviceOverrides.every(plan =>
  plan[rule].featureIds.includes(featureId)
    || (plan[rule].everyFeature && !unknown && (!ownPathChanged || plan.changedFeatures.includes(featureId))));

// 바뀐 파일로 계획보다 높아야 하는 범위(하한)를 계산한다. changes[baseline]이 배열이 아니면 기준 커밋을 읽을 수 없다는 뜻이며,
// 전체 회귀와 함께 모든 플랫폼 기능(v1은 모든 기반 기능)에 실기기 하한을 만든다.
// baselineInventories[baseline]은 기준 태그 시점의 기능 목록이다(v2에서만 쓴다). 없거나 읽을 수 없으면 모든 기능을 새 기능으로 본다.
// deviceFloor는 검증 중인 마켓 플랫폼 실기기에서 실행해야 하는 기능과 그 규칙(foundation·platform·platform-first)이다.
export function computeFloor({ merged, inventory, changes, baselineInventories, target }) {
  const files = [];
  let unknown = false;
  for (const baseline of merged.baselines) {
    if (baseline === null) continue;
    const changed = changes?.[baseline];
    if (Array.isArray(changed)) files.push(...changed); else unknown = true;
  }
  const firstRelease = merged.baselines.includes(null);
  const regressionPaths = Array.isArray(inventory.regressionPaths) ? inventory.regressionPaths : policy.floors.defaultRegressionPaths;
  const hits = paths => Array.isArray(paths) && files.some(file => paths.some(p => touches(file, p)));
  const touched = inventory.features.filter(f => hits(f.paths) || hits(platformPathsFor(f, target))).map(f => f.id);
  const regressionTriggered = firstRelease || unknown || files.some(file => regressionPaths.some(p => touches(file, p)));
  const regression = regressionTriggered && (firstRelease || !merged.regressionOverride);
  const platforms = marketPlatforms(target);
  const deviceFloor = platforms.length === 0 ? [] : inventory.schemaVersion === 2
    ? platformFloor({ merged, inventory, files, hits, firstRelease, unknown, baselineInventories, target })
    : foundationFloor({ merged, inventory, touched, unknown });
  return { touched, regression, deviceFloor, platforms, level: regression ? 'L3' : deviceFloor.length > 0 ? 'L2' : 'L1' };
}

function foundationFloor({ merged, inventory, touched, unknown }) {
  return inventory.features.filter(f => f.foundation === true).map(f => f.id)
    .filter(id => (unknown || merged.changedFeatures.includes(id) || touched.includes(id))
      && !waived(merged, 'foundation', id, { ownPathChanged: touched.includes(id), unknown }))
    .sort().map(featureId => ({ featureId, rule: 'foundation' }));
}

// 첫 출시와 기준 태그에 없던 플랫폼 기능은 결제·로그인·광고이거나 분류하지 않았으면 승인된 낮춤이 있어도 실기기에서 실행한다.
// 후보에서 플랫폼 경로를 지우거나 좁혀도 하한을 피하지 못하게, 바뀐 파일은 후보와 기준 태그의 플랫폼 경로를 합쳐 판정한다.
// 형식이 맞지 않거나 읽을 수 없는 기준 기능 목록은 없는 것으로 보고 중앙 기본 경로를 더한다.
function platformFloor({ merged, inventory, files, hits, firstRelease, unknown, baselineInventories, target }) {
  const bases = merged.baselines.filter(baseline => baseline !== null).map(baseline => baselineInventories?.[baseline]);
  const readable = bases.filter(validInventory);
  const unreadable = readable.length !== bases.length;
  const featureOf = (source, id) => source.features.find(f => f.id === id);
  const ownPaths = (source, id) => platformPathsFor(featureOf(source, id), target);
  const platformPathsOf = id => [inventory, ...readable].flatMap(source => ownPaths(source, id));
  const commonOf = source => source.schemaVersion === 2 && Array.isArray(source.platformPaths)
    ? platformPathsFor(source, target) : policy.floors.defaultPlatformPaths;
  const commonPaths = [...new Set([...[inventory, ...readable].flatMap(commonOf), ...(unreadable ? policy.floors.defaultPlatformPaths : [])])];
  const platformFeatures = inventory.features.map(f => f.id).filter(id => platformPathsOf(id).length > 0);
  const own = new Set(platformFeatures.filter(id => hits(platformPathsOf(id))));
  const raised = new Set(own);
  if (unknown || files.some(file => commonPaths.some(p => touches(file, p)))) {
    for (const id of platformFeatures.length > 0 ? platformFeatures : inventory.features.filter(f => f.core).map(f => f.id)) raised.add(id);
  }
  const isNew = id => firstRelease || unreadable || readable.some(base => !featureOf(base, id)
    || ((featureOf(inventory, id)?.platformPathsByMarket !== undefined || featureOf(base, id)?.platformPathsByMarket !== undefined)
      && ownPaths(inventory, id).length > 0
      && (ownPaths(base, id).length === 0 || featureOf(base, id)?.platformPathsByMarket === undefined)));
  const first = new Set(platformFeatures.filter(isNew));
  const waivable = id => !first.has(id) || PLATFORM_KINDS[featureOf(inventory, id).platformKind] === 'waivable-by-plan';
  return [...new Set([...first, ...raised])]
    .filter(id => !(waivable(id) && waived(merged, 'platform', id, { ownPathChanged: own.has(id), unknown })))
    .sort((a, b) => a.localeCompare(b)).map(featureId => ({ featureId, rule: first.has(featureId) ? 'platform-first' : 'platform' }));
}
