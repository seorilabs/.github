#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { githubDownload, githubJson, githubPaginate, resolveToken } from '../github-rest.mjs';
import { carriedForwardFeatures } from './carry-forward.mjs';
import { git, localChangedFiles, remoteChangedFiles, unlessMissing } from './changed-files.mjs';
import { computeFloor, DEVICE_ENVIRONMENTS, environmentOf, highestLevel, mergeTestPlans, policy, RELEASE_ONLY_TARGETS,
  testPlanProblems, touches, validInventory } from './test-plan.mjs';

const schema = JSON.parse(readFileSync(new URL('../../contracts/development-evidence.schema.json', import.meta.url), 'utf8'));
const checkSchema = new Ajv2020({ allErrors: true }).compile(schema);
const MAX_RUN_AGE_MS = policy.runs.maxAgeHours * 60 * 60 * 1000;
const REVIEW = policy.redesignReview;
const INVENTORY_PATH = policy.runs.featureInventory;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const PHASES = Object.keys(policy.phases).filter(key => key.startsWith('before-'));
const TARGETS = Object.keys(policy.testLevels.marketPlatforms);
const SHA_PATTERN = /^[a-f0-9]{40}$/u;
const PLAN_PATH = /^docs\/design\/[^/]+\/test-plan\.json$/u;
// CI 실행 링크. 저장소·실행 ID·재시도 번호만 꺼내 고정 API 경로로 조회한다.
const CI_RUN_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/actions\/runs\/([0-9]+)(?:\/attempts\/([0-9]+))?$/u;
const CI_EXECUTOR = policy.runs.ciExecutor.executor;

const sameFolder = design => design.testPlan === `${String(design.document).split('/').slice(0, 3).join('/')}/test-plan.json`;
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

const ASPECTS = ['functional', 'ux'];
const passedRound = round => ASPECTS.every(aspect => round[aspect].status === 'passed');
const blockedRound = round => ASPECTS.some(aspect => round[aspect].status === 'blocked');
const fullRound = round => round.scope !== 'fixes';
const coversFeature = (round, id) => ASPECTS.every(aspect => round[aspect].featureIds.includes(id));
// 실패한 판정이 실패한 기능을 따로 적지 않았으면 그 판정이 다룬 기능을 모두 실패로 본다.
const failedFeatures = ({ status, featureIds, failedFeatureIds }) => failedFeatureIds ?? (status === 'failed' ? featureIds : []);
const parallelRounds = (a, b) => fullRound(a) && fullRound(b) && a.sourceSha === b.sourceSha && !sameName(a.reviewer, b.reviewer);

// 회차를 기록했다면 재설계가 아니어도 순서·독립성·해결 여부를 확인한다.
// 새 화면·UI 개편의 검수는 전체 회차를 두 번 이상 마쳤고, 마지막 회차가 통과했으며, 실패한 기능이 모두 그 뒤에 통과했을 때 끝난다.
// 실행하지 못한(blocked) 회차는 마친 회차와 실패 횟수에 넣지 않는다.
function checkReviewRounds(document, { redesign, coreFeatures, inventoryIds, times, errors }) {
  const rounds = document.reviewRounds;
  if (document.productKind === 'service' && rounds.length !== 0) errors.push('SERVICE_WITH_UI_ROUNDS');
  // 앞 회차를 근거에서 생략하면 첫 번호를 실제 번호로 적고 그 보고서를 연결한다.
  const first = rounds[0]?.number ?? 1;
  if (first !== 1 && !document.priorReviewReport) errors.push('PRIOR_REVIEW_REPORT_REQUIRED');
  const approvals = document.additionalIterationApprovals ?? [document.additionalIterationApproval].filter(Boolean);
  if (document.additionalIterationApprovals) {
    if (new Set(approvals.map(approval => approval.maxRound)).size !== approvals.length) errors.push('DUPLICATE additional-iteration-approval-maxRound');
    if (approvals.some(approval => {
      const parsed = Date.parse(approval.approvedAt);
      return !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 19) !== approval.approvedAt.slice(0, 19);
    })) errors.push('INVALID_ADDITIONAL_ITERATION_APPROVAL_TIME');
  }
  // 기능별 실패 횟수(count), 마지막으로 실패한 회차가 끝난 시각(until), 실패한 뒤 아직 통과하지 못한 판정(pending).
  const failures = new Map();
  const unpassed = () => [...failures.keys()].filter(id => failures.get(id).pending.size > 0);
  let fullRounds = 0, blockedBefore = 0;
  rounds.forEach((round, index) => {
    const last = index === rounds.length - 1, blocked = blockedRound(round), full = fullRound(round);
    const plannedAt = Date.parse(round.plannedAt), completedAt = Date.parse(round.completedAt);
    if (round.number !== first + index) errors.push('ROUND_SEQUENCE');
    times(round, `round-${round.number}`);
    // 같은 후보의 전체 회차 둘은 검수자가 다르면 동시에 할 수 있다.
    const overlapping = rounds.slice(0, index).filter(other => plannedAt < Date.parse(other.completedAt));
    if (overlapping.length > 1 || overlapping.some(other => !parallelRounds(round, other))) errors.push('ROUND_OVERLAP');
    if (sameName(round.reviewer, document.implementer)) errors.push('INDEPENDENT_REVIEW_REQUIRED');
    if (!full && fullRounds < REVIEW.completion.fullRounds) errors.push('FIXES_ROUND_BEFORE_FULL_REVIEWS');
    const required = full ? coreFeatures : unpassed();
    for (const aspect of ASPECTS) {
      const { status, featureIds, failedFeatureIds, resolutionEvidence } = round[aspect];
      if (featureIds.some(id => !inventoryIds.has(id)) || (!blocked && required.some(id => !featureIds.includes(id)))) errors.push(`FEATURE_COVERAGE ${aspect}-${round.number}`);
      if (failedFeatureIds && (status === 'passed' || failedFeatureIds.some(id => !featureIds.includes(id)))) errors.push(`FAILED_FEATURE_MISMATCH ${aspect}-${round.number}`);
      if (status !== 'passed' && (last || !resolutionEvidence)) errors.push(`UNRESOLVED_REVIEW ${round.number}-${aspect}`);
    }
    if (blocked) blockedBefore += 1;
    else {
      const counted = round.number - blockedBefore;
      if (unpassed().some(id => failures.get(id).count >= REVIEW.extraRounds.afterSameFeatureFailures)
        && !approvals.some(approval => approval.maxRound >= counted && Date.parse(approval.approvedAt) <= plannedAt)) errors.push('EXTRA_ROUND_APPROVAL_REQUIRED');
      if (full) fullRounds += 1;
    }
    // 동시에 한 회차는 서로의 결과를 바꾸지 않는다. 한쪽의 통과로 다른 쪽의 실패를 지우지 않고, 둘 다 실패해도 한 번으로 센다.
    const failedIn = Object.fromEntries(ASPECTS.map(aspect => [aspect, failedFeatures(round[aspect])]));
    for (const [id, { until, pending }] of failures) {
      if (blocked || plannedAt < until) continue;
      for (const aspect of pending) if (round[aspect].featureIds.includes(id) && !failedIn[aspect].includes(id)) pending.delete(aspect);
    }
    for (const id of new Set(ASPECTS.flatMap(aspect => failedIn[aspect]))) {
      const { count, until, pending } = failures.get(id) ?? { count: 0, until: 0, pending: new Set() };
      for (const aspect of ASPECTS) if (failedIn[aspect].includes(id)) pending.add(aspect);
      failures.set(id, { count: count + (!blocked && plannedAt >= until ? 1 : 0), until: Math.max(until, completedAt), pending });
    }
  });
  const complete = coreFeatures.length > 0 && fullRounds >= REVIEW.completion.fullRounds && passedRound(rounds.at(-1)) && unpassed().length === 0;
  if (redesign && !complete) errors.push('UI_REVIEW_INCOMPLETE');
}

// 마지막 전체 회차부터 끝까지, 실행을 마친 회차.
function roundsSinceFullReview(rounds) {
  const completed = rounds.filter(round => !blockedRound(round));
  const start = completed.findLastIndex(fullRound);
  return start < 0 ? [] : completed.slice(start);
}

// 마지막 전체 회차 뒤에 경로가 바뀌었지만 그 뒤 회차가 다루지 않은 기능을 알린다. 알리기만 하고 판정에는 쓰지 않는다.
// 수정 확인 회차가 다룬 기능은 그 회차의 커밋부터 비교한다. changedFiles[sha]가 배열이 아니면 비교하지 못했다는 뜻이며 featureIds를 null로 둔다.
function unreviewedChanges(document, { features, changedFiles }) {
  const rounds = roundsSinceFullReview(document.reviewRounds), full = rounds[0];
  if (!full || full.sourceSha === document.sourceSha) return {};
  const filesSince = round => round.sourceSha === document.sourceSha ? [] : changedFiles?.[round.sourceSha];
  const changed = ({ id, paths = [] }) => {
    const files = filesSince(rounds.findLast(round => round === full || coversFeature(round, id)));
    return paths.some(path => files.some(file => touches(file, path)));
  };
  const featureIds = rounds.every(round => Array.isArray(filesSince(round))) ? features.filter(changed).map(f => f.id) : null;
  return { unreviewedChanges: { round: full.number, sourceSha: full.sourceSha, featureIds } };
}

// context.plans[designId] = { approved, plan }: approvedCommit이 후보의 조상이고 그 커밋에서 읽은 계획일 때만 approved다.
// context.changes[baseline] = 기준 태그부터 후보까지 바뀐 파일 목록, 기준 커밋을 읽을 수 없으면 null.
// context.reviewedChanges[sha] = 마지막 전체 회차와 그 뒤 회차의 커밋부터 후보까지 바뀐 파일 목록, 비교하지 못했으면 null.
export function validateDevelopmentEvidence(document, context) {
  const errors = [];
  if (!checkSchema(document)) {
    return { ok: false, errors: [...new Set(checkSchema.errors.map(e => `EVIDENCE_SCHEMA ${e.instancePath || '/'}: ${e.keyword}`))] };
  }
  const { target, phase } = context;
  const now = Date.parse(context.now ?? new Date().toISOString());
  if (!Number.isFinite(now)) errors.push('INVALID_CURRENT_TIME');
  if (!PHASES.includes(phase)) errors.push('INVALID_PHASE');
  for (const key of ['repository', 'sourceSha']) {
    if (document[key] !== context[key]) errors.push(`CANDIDATE_MISMATCH ${key}`);
  }
  // 여러 마켓이 함께 쓰는 근거는 target에 마켓을 모두 적는다. 검증 중인 마켓이 없으면 거절한다.
  if (![document.target].flat().includes(target)) errors.push('CANDIDATE_MISMATCH target');
  const unique = (values, label) => {
    if (new Set(values).size !== values.length) errors.push(`DUPLICATE ${label}`);
  };
  const times = (value, label) => {
    const plan = Date.parse(value.plannedAt), start = Date.parse(value.startedAt), end = Date.parse(value.completedAt);
    const ordered = [plan, start, end].every(Number.isFinite) && plan <= start && start <= end && end <= now;
    if (!ordered) errors.push(`EXECUTION_ORDER ${label}`);
    return ordered;
  };

  const conditions = document.acceptance.map(a => a.id);
  const tddIds = document.tdd.map(t => t.acceptanceId);
  unique(conditions, 'acceptance'); unique(tddIds, 'tdd');
  if (conditions.some(id => !tddIds.includes(id)) || tddIds.some(id => !conditions.includes(id))) errors.push('TDD_ACCEPTANCE_COVERAGE');
  const mixed = document.productKind === 'mixed';
  const ui = document.productKind !== 'service';
  if (context.requireUi !== false && !ui) errors.push('UI_REQUIRED');

  const inventory = context.featureInventory;
  const inventoryValid = validInventory(inventory);
  if (!inventoryValid) errors.push('SOURCE_FEATURE_INVENTORY_REQUIRED');
  const features = inventoryValid ? inventory.features : [];
  const inventoryIds = new Set(features.map(f => f.id));
  const serviceIds = new Set(mixed ? features.filter(f => f.runtimeKind === 'service').map(f => f.id) : []);
  const uiIds = new Set(features.filter(f => !serviceIds.has(f.id)).map(f => f.id));
  if (mixed && (serviceIds.size === 0 || uiIds.size === 0)) errors.push('MIXED_FEATURE_KINDS_REQUIRED');

  unique(document.designs.map(d => d.id), 'design');
  const plans = [];
  for (const design of document.designs) {
    // 계획은 그 설계와 같은 폴더의 test-plan.json이어야 한다. 다른 설계의 계획을 끌어다 쓰지 못하게 한다.
    if (!sameFolder(design)) { errors.push(`TEST_PLAN_DESIGN_MISMATCH ${design.id}`); continue; }
    const entry = context.plans?.[design.id];
    if (!entry?.approved || !entry.plan) { errors.push(`TEST_PLAN_UNAPPROVED ${design.id}`); continue; }
    const problems = inventoryValid ? testPlanProblems(entry.plan, inventory) : [];
    if (problems.length > 0) { errors.push(...problems.map(problem => `TEST_PLAN_INVALID ${design.id} ${problem}`)); continue; }
    plans.push(entry.plan);
  }
  const runs = document.runs;
  unique(runs.map(r => r.id), 'run');
  const completedAt = runs.length === 0 ? null : runs.map(r => r.completedAt).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  if (!inventoryValid || plans.length !== document.designs.length) return { ok: false, errors: [...new Set(errors)], level: null, completedAt };

  const merged = mergeTestPlans(plans);
  if (!merged.releaseAllowed) errors.push('RELEASE_NOT_AUTHORIZED development-only');
  const floor = computeFloor({ merged, inventory, changes: context.changes, baselineInventories: context.baselineInventories, target });
  const level = highestLevel([merged.level, floor.level]);
  const carried = carriedForwardFeatures(document, context, features, now, errors);
  if (merged.foundationRerun) for (const id of carried) errors.push(`CARRY_FORWARD_FORBIDDEN ${id}`);
  const usable = merged.foundationRerun ? new Set() : carried;
  const changedScope = [...new Set([...merged.changedFeatures, ...floor.touched])];
  for (const id of changedScope) if (carried.has(id)) errors.push(`CARRY_FORWARD_AFFECTED ${id}`);
  const fullScope = [...new Set([...features.map(f => f.id).filter(id => !usable.has(id) || changedScope.includes(id)), ...changedScope])];

  // 개발 환경 실행은 빌드 전부터, 실기기 실행은 제출·승격 직전부터 요구한다. 웹·서비스는 배포가 곧 출시다.
  const releasePhase = phase === 'before-release' || (RELEASE_ONLY_TARGETS.includes(target) && phase === 'before-deploy');
  const active = merged.environments.filter(env => env === 'dev' || releasePhase);

  // CI 실행은 GitHub API로 읽은 실행이 같은 저장소·후보 SHA·성공·기능 목록의 E2E workflow일 때만 인정한다.
  // 확인되면 구현자와 다른 실행자로 보고, 기한은 API의 마지막 갱신 시각으로 잰다.
  const ciProblem = run => {
    if (environmentOf(run.kind) !== 'dev') return 'CI_RUN_KIND';
    const info = context.ciRuns?.[run.ciRun.url];
    if (!info) return 'CI_RUN_UNVERIFIED';
    if (run.ciRun.url.match(CI_RUN_URL)?.[1] !== document.repository || info.repository?.full_name !== document.repository || info.head_sha !== context.sourceSha) return 'CI_RUN_MISMATCH';
    if (info.status !== 'completed' || info.conclusion !== 'success') return 'CI_RUN_NOT_SUCCESSFUL';
    if (inventory.e2e === undefined || info.path !== inventory.e2e.workflow) return 'CI_RUN_WORKFLOW';
    return null;
  };
  const valid = [];
  for (const run of runs) {
    const ordered = times(run, `run-${run.id}`);
    const ci = run.executor === CI_EXECUTOR;
    const problem = ci ? ciProblem(run) : null;
    if (problem) errors.push(`${problem} ${run.id}`);
    unique(run.scenarios.map(s => s.id), `scenario ${run.id}`);
    for (const id of new Set(run.scenarios.flatMap(s => s.featureIds))) if (!inventoryIds.has(id)) errors.push(`RUN_UNKNOWN_FEATURE ${run.id} ${id}`);
    const device = DEVICE_ENVIRONMENTS.includes(environmentOf(run.kind));
    if (ui && !mixed && run.kind === 'service-runtime') errors.push(`UI_RUNTIME_REQUIRED ${run.id}`);
    if (!ui && run.kind !== 'service-runtime') errors.push(`SERVICE_RUNTIME_REQUIRED ${run.id}`);
    let runtimeMatches = true;
    if (mixed) for (const id of new Set(run.scenarios.flatMap(s => s.featureIds))) {
      if (serviceIds.has(id) !== (run.kind === 'service-runtime')) {
        runtimeMatches = false;
        errors.push(`RUN_FEATURE_RUNTIME_MISMATCH ${run.id} ${id}`);
      }
    }
    const finishedAt = ci && !problem ? context.ciRuns[run.ciRun.url].updated_at : run.completedAt;
    const fresh = now - Date.parse(finishedAt) <= MAX_RUN_AGE_MS;
    if (!fresh) errors.push(`RUN_EXPIRED ${run.id}`);
    if (run.sourceSha !== context.sourceSha) errors.push(`RUN_CANDIDATE_MISMATCH ${run.id}`);
    // 대상 마켓의 기기·실제 SDK 실행을 명시한 출시 지문과 대조한다. SDK 대체 검수는 아래 승인 계획의 지문도 항상 검사한다.
    if ((device || run.nativeSdk) && context.configurationFingerprint && run.target === target && run.configurationFingerprint !== context.configurationFingerprint) errors.push(`CONFIGURATION_CHANGED ${run.id}`);
    if (sameName(run.executor, document.implementer) && (level === 'L3' || (level === 'L2' && device) || run.nativeSdk)) errors.push(`INDEPENDENT_RUN_REQUIRED ${run.id}`);
    if (ordered && fresh && !problem && runtimeMatches && run.sourceSha === context.sourceSha) valid.push(run);
  }
  if (mixed && (!valid.some(run => run.kind === 'service-runtime') || !valid.some(run => run.kind !== 'service-runtime')))
    errors.push('MIXED_RUN_KINDS_REQUIRED');
  const covers = (env, feature) => valid.some(run => environmentOf(run.kind) === env && run.scenarios.some(s => s.featureIds.includes(feature)));
  const deviceCovers = feature => valid.some(run => run.target === target && floor.platforms.includes(environmentOf(run.kind))
    && run.scenarios.some(s => s.featureIds.includes(feature)));
  const nativeCovers = feature => {
    const approval = merged.platformValidation.find(v => v.target === target && v.featureId === feature);
    if (!approval) return false;
    return valid.some(run => run.kind === 'native-development' && run.target === target && run.nativeSdk?.mode === 'real'
      && run.configurationFingerprint === approval.configurationFingerprint
      && floor.platforms.includes(run.nativeSdk.runtime === 'ios-simulator' ? 'ios' : 'android')
      && approval.checks.every(id => run.scenarios.some(s => s.id === id && s.featureIds.includes(feature))));
  };

  const planned = new Set();
  for (const env of active) for (const feature of merged.level === 'L3' ? fullScope : changedScope) {
    planned.add(`${env} ${feature}`);
    if (!covers(env, feature)) errors.push(`RUN_COVERAGE ${env} ${feature}`);
  }
  if (floor.regression) for (const env of active) for (const feature of fullScope) {
    if (!planned.has(`${env} ${feature}`) && !covers(env, feature)) errors.push(`TEST_LEVEL_BELOW_FLOOR regression ${feature} ${env}`);
  }
  if (releasePhase) for (const { featureId, rule } of floor.deviceFloor) {
    if (!deviceCovers(featureId) && !nativeCovers(featureId)) errors.push(`TEST_LEVEL_BELOW_FLOOR ${rule} ${featureId} ${floor.platforms.join('|')}`);
  }

  const coreFeatures = features.filter(f => mixed ? uiIds.has(f.id) : f.core).map(f => f.id).filter(id => !usable.has(id));
  checkReviewRounds(document, { redesign: merged.redesign, coreFeatures, inventoryIds: mixed ? uiIds : inventoryIds, times, errors });

  if (releasePhase && merged.releaseAllowed) {
    if (!merged.markets.includes(target)) errors.push(`RELEASE_NOT_AUTHORIZED market ${target}`);
    if (merged.until === 'test-track') errors.push('RELEASE_NOT_AUTHORIZED until test-track');
    // Play production 승격은 승인된 단계적 출시 비율을 넘지 못한다. 비율을 주지 않으면 완전 출시(1)다.
    const rollout = context.rollout ?? 1;
    if (target === 'google-play' && !(rollout <= merged.rollout)) errors.push(`RELEASE_NOT_AUTHORIZED rollout ${rollout} > ${merged.rollout}`);
  }
  const unresolved = [...new Set(errors)];
  return { ok: unresolved.length === 0, errors: unresolved, level, completedAt,
    ...(merged.redesign ? unreviewedChanges(document, { features: features.filter(f => uiIds.has(f.id)), changedFiles: context.reviewedChanges }) : {}) };
}

const EVIDENCE_ARCHIVE_TAG = 'development-evidence';

const baselineShas = document => Array.isArray(document?.carriedForward)
  ? [...new Set(document.carriedForward.map(item => item?.baselineSha).filter(sha => SHA_PATTERN.test(sha ?? '')))] : [];
const readableDesigns = document => document?.schemaVersion === 2 && Array.isArray(document.designs)
  ? document.designs.filter(d => typeof d?.id === 'string' && SHA_PATTERN.test(d.approvedCommit ?? '') && PLAN_PATH.test(d.testPlan ?? '') && sameFolder(d)) : [];
const planBaselines = plans => [...new Set(Object.values(plans).map(entry => entry.plan?.baseline)
  .filter(ref => typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(ref)))];
const ciRunUrls = document => document?.schemaVersion === 2 && Array.isArray(document.runs)
  ? [...new Set(document.runs.map(run => run?.ciRun?.url).filter(url => typeof url === 'string' && CI_RUN_URL.test(url)))] : [];
// 재설계 후보에서 마지막 전체 회차와 그 뒤 회차가 본 다른 커밋. 목록 출력에만 쓴다.
const reviewedShas = (document, plans) => Object.values(plans).some(entry => entry.plan?.redesign === true) && checkSchema(document)
  ? [...new Set(roundsSinceFullReview(document.reviewRounds).map(round => round.sourceSha))].filter(sha => sha !== document.sourceSha) : [];
const parseJson = text => { try { return JSON.parse(text); } catch { return null; } };

function decodeContents(file) {
  if (file?.encoding !== 'base64' || typeof file.content !== 'string' || !(file.size <= MAX_FILE_BYTES)) return null;
  return parseJson(Buffer.from(file.content, 'base64').toString('utf8'));
}

async function readRemoteInventory(repository, ref, request) {
  const inventoryFile = await githubJson(`/repos/${repository}/contents/${INVENTORY_PATH}?ref=${ref}`, request);
  if (inventoryFile?.encoding !== 'base64' || typeof inventoryFile.content !== 'string') throw new Error('SOURCE_FEATURE_INVENTORY_UNREADABLE');
  try { return JSON.parse(Buffer.from(inventoryFile.content, 'base64').toString('utf8')); }
  catch { throw new Error('SOURCE_FEATURE_INVENTORY_INVALID_JSON'); }
}

// 로컬 --file 검증은 현재 저장소의 git으로 Release 검증과 같은 비교를 한다.
const isAncestor = (ref, sourceSha) => git('merge-base', '--is-ancestor', ref, sourceSha).status === 0;
function readLocalContext(document, sourceSha, inventory) {
  const baselines = {}, plans = {}, changes = {}, baselineInventories = {}, reviewedChanges = {};
  if (!SHA_PATTERN.test(sourceSha ?? '')) return { baselines, plans, changes, baselineInventories, reviewedChanges };
  for (const baselineSha of baselineShas(document)) {
    const inventory = git('show', `${baselineSha}:${INVENTORY_PATH}`);
    baselines[baselineSha] = { changedFiles: localChangedFiles(baselineSha, sourceSha), inventory: inventory.status === 0 ? parseJson(inventory.stdout) : null };
  }
  for (const design of readableDesigns(document)) {
    const approved = isAncestor(design.approvedCommit, sourceSha);
    const file = approved ? git('show', `${design.approvedCommit}:${design.testPlan}`) : null;
    plans[design.id] = { approved, plan: file?.status === 0 && Buffer.byteLength(file.stdout) <= MAX_FILE_BYTES ? parseJson(file.stdout) : null };
  }
  for (const baseline of planBaselines(plans)) changes[baseline] = localChangedFiles(baseline, sourceSha);
  for (const sha of reviewedShas(document, plans)) reviewedChanges[sha] = localChangedFiles(sha, sourceSha);
  if (inventory?.schemaVersion === 2) for (const baseline of planBaselines(plans)) {
    const file = git('show', `${baseline}:${INVENTORY_PATH}`);
    baselineInventories[baseline] = file.status === 0 ? parseJson(file.stdout) : null;
  }
  return { baselines, plans, changes, baselineInventories, reviewedChanges };
}

// 기준 커밋·태그나 그 시점 파일이 없으면(404) 읽을 수 없는 기준으로 둔다. 그 밖의 조회 실패는 그대로 멈춘다.
async function readRemoteContext(document, repository, sourceSha, request, inventory) {
  const baselines = {}, plans = {}, changes = {}, baselineInventories = {}, reviewedChanges = {};
  for (const baselineSha of baselineShas(document)) {
    baselines[baselineSha] = {
      changedFiles: await remoteChangedFiles(repository, baselineSha, sourceSha, request),
      inventory: await readRemoteInventory(repository, baselineSha, request).catch(unlessMissing),
    };
  }
  for (const design of readableDesigns(document)) {
    const compare = await githubJson(`/repos/${repository}/compare/${design.approvedCommit}...${sourceSha}`, request).catch(unlessMissing);
    const approved = ['ahead', 'identical'].includes(compare?.status);
    const path = design.testPlan.split('/').map(encodeURIComponent).join('/');
    const file = approved ? await githubJson(`/repos/${repository}/contents/${path}?ref=${design.approvedCommit}`, request).catch(unlessMissing) : null;
    plans[design.id] = { approved, plan: decodeContents(file) };
  }
  for (const baseline of planBaselines(plans)) changes[baseline] = await remoteChangedFiles(repository, baseline, sourceSha, request);
  // 알림에만 쓰는 비교이므로 조회가 실패해도 검증을 멈추지 않고 확인하지 못했다고 알린다.
  for (const sha of reviewedShas(document, plans)) reviewedChanges[sha] = await remoteChangedFiles(repository, sha, sourceSha, request).catch(() => null);
  if (inventory?.schemaVersion === 2) for (const baseline of planBaselines(plans)) {
    baselineInventories[baseline] = await readRemoteInventory(repository, encodeURIComponent(baseline), request).catch(error => {
      if (error?.status === 404 || /^SOURCE_FEATURE_INVENTORY_/u.test(error?.message ?? '')) return null;
      throw error;
    });
  }
  return { baselines, plans, changes, baselineInventories, reviewedChanges };
}

// CI 실행은 로컬 검증에서도 API로 확인한다. 토큰이 없거나 조회에 실패하면(404·403·5xx·네트워크) 확인 못 한 실행으로
// 남겨 CI_RUN_UNVERIFIED로 실패시킨다. 통과로 넘기지 않는다.
async function readCiRuns(document, request) {
  const ciRuns = {};
  const urls = ciRunUrls(document);
  if (urls.length === 0) return ciRuns;
  try { resolveToken(request.token, request.env); } catch { return ciRuns; }
  for (const url of urls) {
    const [, repository, id, attempt] = url.match(CI_RUN_URL);
    const run = await githubJson(`/repos/${repository}/actions/runs/${id}${attempt ? `/attempts/${attempt}` : ''}`, request).catch(() => null);
    if (run) ciRuns[url] = run;
  }
  return ciRuns;
}

/**
 * 태그 없는 build-only·웹 검수 보관함은 draft Release 다. GitHub 의 태그 조회
 * (`GET /releases/tags/{tag}`)는 draft 를 돌려주지 않으므로 목록에서 찾는다. 목록의 draft 는
 * 저장소 push 권한이 있는 토큰에만 보인다 — 읽기 전용 토큰이면 보관함 없음으로 멈춘다.
 */
async function findEvidenceArchive(repository, request) {
  const releases = await githubPaginate(`/repos/${repository}/releases?per_page=100`, request);
  const archives = releases.filter(release => release.tag_name === EVIDENCE_ARCHIVE_TAG && release.draft === true);
  if (archives.length !== 1) {
    throw new Error(`DEVELOPMENT_EVIDENCE_ARCHIVE_${archives.length === 0 ? 'MISSING' : 'AMBIGUOUS'} draft Release '${EVIDENCE_ARCHIVE_TAG}' ${archives.length}개 (목록의 draft 는 push 권한 토큰에만 보인다)`);
  }
  return archives[0];
}

export async function verifyReleaseDevelopmentEvidence(options) {
  const { repository, tag, sourceSha, target, phase, token, env = process.env, fetchImpl = globalThis.fetch } = options;
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(repository ?? '') || !SHA_PATTERN.test(sourceSha ?? '') || !PHASES.includes(phase) || !TARGETS.includes(target) || !tag) throw new Error('INVALID_EVIDENCE_CONTEXT');
  const request = { token, env, fetchImpl };
  const release = tag === EVIDENCE_ARCHIVE_TAG
    ? await findEvidenceArchive(repository, request)
    : await githubJson(`/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`, request);
  const assets = await githubPaginate(`/repos/${repository}/releases/${release.id}/assets?per_page=100`, request);
  // 단계마다 마켓 전용 보고서를 먼저 찾고, 없으면 여러 마켓이 함께 쓰는 보고서를 읽는다.
  const prefix = tag === EVIDENCE_ARCHIVE_TAG ? `development-evidence.${sourceSha}` : 'development-evidence';
  const namesFor = assetPhase => [`${prefix}.${target}.${assetPhase}.json`, `${prefix}.${assetPhase}.json`];
  // 나중 단계 보고서가 따로 없으면 같은 후보의 앞 단계 보고서를 읽는다(before-release → before-deploy → before-build).
  const fallback = policy.phases.assetFallback;
  const candidates = fallback.slice(fallback.indexOf(phase)).flatMap(namesFor);
  const assetName = candidates.find(name => assets.some(asset => asset.name === name)) ?? candidates[0];
  const matches = assets.filter(asset => asset.name === assetName);
  if (matches.length !== 1) throw new Error(`REQUIRED_DEVELOPMENT_EVIDENCE_MISSING ${candidates.join(' | ')}`);
  const asset = matches[0];
  if (!Number.isSafeInteger(asset.id) || asset.id <= 0 || asset.size > MAX_FILE_BYTES) throw new Error('INVALID_EVIDENCE_ASSET');
  const bytes = await githubDownload(`/repos/${repository}/releases/assets/${asset.id}`, request);
  if (bytes.length > MAX_FILE_BYTES) throw new Error('EVIDENCE_ASSET_TOO_LARGE');
  let document;
  try { document = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('INVALID_EVIDENCE_JSON'); }
  const featureInventory = await readRemoteInventory(repository, sourceSha, request);
  const remote = await readRemoteContext(document, repository, sourceSha, request, featureInventory);
  const ciRuns = await readCiRuns(document, request);
  const result = validateDevelopmentEvidence(document, { ...options, featureInventory, ...remote, ciRuns });
  if (!result.ok) throw new Error(result.errors.join('\n'));
  return { ...result, assetId: asset.id };
}

export async function runDevelopmentEvidenceCli(argv, env = process.env) {
  const args = new Map();
  const allowed = new Set(['file', 'feature-inventory', 'repo', 'tag', 'sha', 'target', 'phase', 'configuration-fingerprint',
    'rollout', 'after']);
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/u, '');
    if (!argv[i]?.startsWith('--') || !allowed.has(key) || !argv[i + 1] || argv[i + 1].startsWith('--') || args.has(key)) throw new Error('INVALID_EVIDENCE_ARGUMENT');
    args.set(key, argv[i + 1]);
  }
  const context = { repository: args.get('repo') ?? env.GITHUB_REPOSITORY, sourceSha: args.get('sha'), target: args.get('target'), tag: args.get('tag'), phase: args.get('phase'), configurationFingerprint: args.get('configuration-fingerprint'), requireUi: args.get('target') !== 'service' };
  if (args.has('rollout')) {
    const rollout = Number(args.get('rollout'));
    if (!/^(0(\.\d+)?|1(\.0+)?)$/u.test(args.get('rollout')) || !(rollout > 0 && rollout <= 1)) throw new Error('INVALID_EVIDENCE_ARGUMENT');
    context.rollout = rollout;
  }
  if (!PHASES.includes(context.phase) || !TARGETS.includes(context.target)) throw new Error('INVALID_EVIDENCE_CONTEXT');
  let result;
  if (args.has('file')) {
    const document = JSON.parse(readFileSync(args.get('file'), 'utf8'));
    const featureInventory = JSON.parse(readFileSync(args.get('feature-inventory') ?? INVENTORY_PATH, 'utf8'));
    const local = readLocalContext(document, context.sourceSha, featureInventory);
    const ciRuns = await readCiRuns(document, { env });
    result = validateDevelopmentEvidence(document, { ...context, featureInventory, ...local, ciRuns });
  } else {
    result = await verifyReleaseDevelopmentEvidence({ ...context, tag: args.get('tag') ?? EVIDENCE_ARCHIVE_TAG, env });
  }
  if (!result.ok) throw new Error(result.errors.join('\n'));
  const after = args.get('after');
  if (after !== undefined && (!Number.isFinite(Date.parse(after)) || !(Date.parse(result.completedAt) >= Date.parse(after)))) throw new Error('EVIDENCE_COMPLETION_BEFORE_BUILD');
  if (env.GITHUB_OUTPUT && result.completedAt) appendFileSync(env.GITHUB_OUTPUT, `completed_at=${result.completedAt}\n`);
  if (result.unreviewedChanges) {
    const { round, sourceSha, featureIds } = result.unreviewedChanges;
    process.stdout.write(`전체 검수 뒤 바뀌었지만 다시 보지 않은 기능(${round}회차 ${sourceSha.slice(0, 7)} 이후): ${featureIds === null ? '확인하지 못함' : featureIds.join(', ') || '없음'}\n`);
  }
  process.stdout.write(`개발 검수 근거 통과${result.level ? `(${result.level})` : ''}: ${context.target} ${context.phase} ${context.sourceSha}\n`);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runDevelopmentEvidenceCli(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error.message}\n`); process.exitCode = 1;
  });
}
