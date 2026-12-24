import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse } from 'yaml';
import { verifyReleaseDevelopmentEvidence, validateDevelopmentEvidence } from '../scripts/release/verify-development-evidence.mjs';
import { APPROVED, SHA, context, evidence, inventory, plan, run } from './helpers/test-levels-fixture.mjs';

const PLAN_PATH = 'docs/design/2026-10-14-example/test-plan.json';
const BASE = 'e'.repeat(40);
const reply = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const encoded = value => { const text = JSON.stringify(value); return { encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') }; };
// 트리 응답: 숫자는 HTTP 상태, 객체는 { 경로: blob SHA 또는 하위 트리 이름 }. `truncated`면 재귀 응답이 잘린 것으로 돌려준다.
function replyTree(value, recursive) {
  if (value === undefined) return reply({ message: 'Not Found' }, 404);
  if (typeof value === 'number') return reply({ message: 'failure' }, value);
  const { truncated = false, always = false, entries } = value;
  return reply({ truncated: always || (truncated && recursive), tree: Object.entries(entries).map(([path, sha]) => {
    const folder = String(sha).startsWith('tree-');
    return { path, sha, mode: folder ? '040000' : '100644', type: folder ? 'tree' : 'blob' };
  }) });
}
function fakeGitHub({ document = evidence(), testPlan = plan(), missing = false, status = 200, duplicate = false, paginated = false, tag = 'v1.0.0', phase = 'before-build', extra = [], archives,
  compare = { status: 'ahead', files: [{ filename: 'src/create/form.ts' }] }, trees = {}, baselineKnown = true } = {}) {
  const calls = [];
  const name = tag === 'development-evidence' ? `development-evidence.${SHA}.google-play.${phase}.json` : `development-evidence.google-play.${phase}.json`;
  const asset = { id: 20, name, size: 10000 };
  const fetchImpl = async url => {
    calls.push(url);
    if (status !== 200) return reply({ message: 'unavailable' }, status);
    // 실제 API 처럼 draft 보관함은 태그 조회가 404 이고 목록에서만 보인다.
    if (url.includes('/releases/tags/')) return tag === 'development-evidence' ? reply({ message: 'Not Found' }, 404) : reply({ id: 10 });
    if (url.includes('/releases?per_page=')) return reply(archives ?? [{ id: 9, tag_name: 'v0.9.0', draft: false }, { id: 10, tag_name: 'development-evidence', draft: true }]);
    if (url.includes('/releases/10/assets?') && paginated && !url.includes('page=2')) return reply([], 200, { link: '<https://api.github.com/repos/seorilabs/example/releases/10/assets?page=2>; rel="next"' });
    if (url.includes('/releases/10/assets?')) return reply(missing ? [] : duplicate ? [asset, asset] : [asset, ...extra]);
    if (url.endsWith('/releases/assets/20')) return reply(document);
    if (url.endsWith(`feature-inventory.json?ref=${BASE}`) && !baselineKnown) return reply({ message: 'Not Found' }, 404);
    if (url.includes('/contents/docs/qa/feature-inventory.json?ref=')) return reply(encoded(inventory()));
    if (url.endsWith(`/compare/${APPROVED}...${SHA}`)) return reply({ status: 'ahead' });
    if (url.endsWith(`/contents/${PLAN_PATH}?ref=${APPROVED}`)) return reply(encoded(testPlan));
    if (url.endsWith(`/compare/v1.0.0...${SHA}`)) return reply({ status: 'ahead', files: [{ filename: 'src/settings/screen.ts' }] });
    if (url.endsWith(`/compare/${BASE}...${SHA}`)) return baselineKnown ? reply(compare) : reply({ message: 'Not Found' }, 404);
    const tree = url.match(/\/git\/trees\/([^?]+)(\?recursive=1)?$/u);
    if (tree) return replyTree(trees[tree[1]], Boolean(tree[2]));
    throw new Error(`Unexpected URL ${url}`);
  };
  return { calls, fetchImpl };
}
const verify = (api, changes = {}) => verifyReleaseDevelopmentEvidence({ ...context(), tag: 'v1.0.0', token: 'fixture-token', fetchImpl: api.fetchImpl, ...changes });

test('Release verifier reads paginated assets and the exact candidate report', async () => {
  const api = fakeGitHub({ paginated: true });
  const result = await verify(api);
  assert.equal(result.ok, true); assert.equal(result.assetId, 20);
  assert.equal(api.calls.filter(url => url.includes('/releases/10/assets?')).length, 2);
});
test('draft evidence archive is found from the release list because tag lookup never returns drafts', async () => {
  const api = fakeGitHub({ tag: 'development-evidence' });
  const result = await verify(api, { tag: 'development-evidence' });
  assert.equal(result.ok, true); assert.equal(result.assetId, 20);
  assert.ok(api.calls.some(url => url.includes('/releases?per_page=')));
  assert.ok(!api.calls.some(url => url.includes('/releases/tags/development-evidence')));
});
for (const [name, archives] of [['no draft archive', [{ id: 9, tag_name: 'v0.9.0', draft: false }]], ['a published archive', [{ id: 10, tag_name: 'development-evidence', draft: false }]], ['two draft archives', [{ id: 10, tag_name: 'development-evidence', draft: true }, { id: 11, tag_name: 'development-evidence', draft: true }]]]) {
  test(`draft evidence lookup stops on ${name}`, async () => {
    const api = fakeGitHub({ tag: 'development-evidence', archives });
    await assert.rejects(verify(api, { tag: 'development-evidence' }), /DEVELOPMENT_EVIDENCE_ARCHIVE/);
  });
}
// 설계 2026-12-24-evidence-gate-relief 6번(AC-6): 여러 마켓이 근거 파일 하나를 함께 쓴다.
const MARKETS = ['google-play', 'app-store'];
const releaseWith = (assets, { tag = 'v1.0.0', testPlan = plan({ release: { markets: ['google-play', 'app-store'] } }) } = {}) => {
  const base = fakeGitHub({ tag, testPlan });
  return { calls: base.calls, fetchImpl: async url => {
    if (url.includes('/releases/10/assets?')) return reply(Object.keys(assets).map((name, index) => ({ id: 30 + index, name, size: 10000 })));
    const asset = url.match(/\/releases\/assets\/(\d+)$/u);
    if (asset) return reply(Object.values(assets)[Number(asset[1]) - 30]);
    return base.fetchImpl(url);
  } };
};
test('AC-6 one shared report passes for every market it names', async () => {
  const api = releaseWith({ 'development-evidence.before-build.json': evidence({ target: MARKETS }) });
  for (const target of MARKETS) assert.equal((await verify(api, { target })).ok, true, target);
  await assert.rejects(verify(api, { target: 'apps-in-toss' }), /CANDIDATE_MISMATCH target/u);
});
test('AC-6 the draft archive holds a shared report per candidate', async () => {
  const tag = 'development-evidence';
  const shared = evidence({ target: MARKETS });
  const api = releaseWith({ [`development-evidence.${SHA}.before-build.json`]: shared }, { tag });
  assert.equal((await verify(api, { tag, target: 'app-store' })).ok, true);
  await assert.rejects(verify(releaseWith({ [`development-evidence.${'f'.repeat(40)}.before-build.json`]: shared }, { tag }), { tag }), /REQUIRED_DEVELOPMENT_EVIDENCE_MISSING/u);
});
test('AC-6 a market report comes before the shared one in the same phase, and a later phase comes before both', async () => {
  const own = 'development-evidence.google-play.before-build.json', shared = 'development-evidence.before-build.json', later = 'development-evidence.before-deploy.json';
  const document = evidence({ target: MARKETS });
  const assets = { [shared]: document, [own]: evidence() };
  assert.equal((await verify(releaseWith(assets))).assetId, 31);
  assert.equal((await verify(releaseWith(assets), { target: 'app-store' })).assetId, 30);
  assert.equal((await verify(releaseWith({ ...assets, [later]: document }), { phase: 'before-deploy' })).assetId, 32);
  assert.equal((await verify(releaseWith({ ...assets, [later]: document }))).assetId, 31);
});
test('AC-6 a shared report that omits the market is rejected instead of falling back to an earlier phase', async () => {
  const assets = { 'development-evidence.google-play.before-build.json': evidence(), 'development-evidence.before-deploy.json': evidence({ target: ['app-store'] }) };
  await assert.rejects(verify(releaseWith(assets), { phase: 'before-deploy' }), /CANDIDATE_MISMATCH target/u);
  assert.equal((await verify(releaseWith({ ...assets, 'development-evidence.google-play.before-deploy.json': evidence() }), { phase: 'before-deploy' })).assetId, 32);
});
test('AC-6 a missing report names the shared file too', async () => {
  await assert.rejects(verify(releaseWith({})), /REQUIRED_DEVELOPMENT_EVIDENCE_MISSING development-evidence\.google-play\.before-build\.json \| development-evidence\.before-build\.json$/u);
});
test('AC-6 a shared report still needs a device run of the market being verified', () => {
  const testPlan = plan({ level: 'L2', environments: ['android', 'ios'], release: { markets: ['google-play', 'app-store'] } });
  const ctx = target => context({ target, phase: 'before-release', plans: { 'D-1': { approved: true, plan: testPlan } }, changes: { 'v1.0.0': ['src/purchase/native.ts'] } });
  const devices = [run('android-1', 'android-device', ['create', 'settings', 'purchase'], { executor: 'device-agent' }), run('ios-1', 'ios-device', ['create', 'settings'], { executor: 'device-agent' })];
  const errors = target => validateDevelopmentEvidence(evidence({ target: MARKETS, runs: devices }), ctx(target)).errors;
  assert.equal(errors('google-play').some(error => error.startsWith('TEST_LEVEL_BELOW_FLOOR')), false);
  assert.ok(errors('app-store').some(error => error.startsWith('TEST_LEVEL_BELOW_FLOOR foundation purchase')), errors('app-store').join('\n'));
});
for (const [name, target] of [['an empty list', []], ['a repeated market', ['google-play', 'google-play']], ['an unknown market', ['google-play', 'steam']]]) {
  test(`AC-6 a target with ${name} fails the evidence schema`, () => {
    assert.ok(validateDevelopmentEvidence(evidence({ target }), context()).errors.some(error => error.startsWith('EVIDENCE_SCHEMA /target')));
  });
}
for (const [name, options] of [['missing report', { missing: true }], ['duplicate report', { duplicate: true }], ['denied readback', { status: 403 }], ['missing release', { status: 404 }], ['invalid JSON document', { document: {} }]]) {
  test(`Release verifier stops on ${name}`, async () => {
    await assert.rejects(verify(fakeGitHub(options)));
  });
}
test('before-deploy reads the build report when no separate deploy report exists', async () => {
  for (const tag of ['v1.0.0', 'development-evidence']) {
    const result = await verify(fakeGitHub({ tag }), { tag, phase: 'before-deploy' });
    assert.equal(result.ok, true); assert.equal(result.assetId, 20);
  }
});
test('a separate deploy report takes precedence over the build report', async () => {
  const api = fakeGitHub({ phase: 'before-deploy', extra: [{ id: 21, name: 'development-evidence.google-play.before-build.json', size: 10000 }] });
  assert.equal((await verify(api, { phase: 'before-deploy' })).assetId, 20);
});
test('the build gate never falls back to a deploy report', async () => {
  await assert.rejects(verify(fakeGitHub({ phase: 'before-deploy' })), /REQUIRED_DEVELOPMENT_EVIDENCE_MISSING/u);
});
test('development policy and example compile under strict JSON Schema', () => {
  const validator = new Ajv2020().compile(JSON.parse(readFileSync('contracts/development-workflow.schema.json', 'utf8')));
  const policy = parse(readFileSync('contracts/development-workflow.yaml', 'utf8'));
  assert.equal(validator(policy), true);
  const changed = structuredClone(policy); changed.design.humanApprovalRequiredBeforeImplementation = false;
  assert.equal(validator(changed), false);
  const template = name => JSON.parse(readFileSync(`docs/agent-governance/templates/${name}`, 'utf8'));
  const example = template('development-evidence.example.json');
  const exampleContext = { repository: example.repository, sourceSha: example.sourceSha, target: 'google-play', phase: 'before-release', rollout: 0.2, now: '2026-10-14T06:00:00Z',
    featureInventory: template('feature-inventory.example.json'), plans: { [example.designs[0].id]: { approved: true, plan: template('test-plan.example.json') } },
    changes: { 'v1.4.0': ['src/adapters/purchase/billing.ts'] } };
  assert.deepEqual(validateDevelopmentEvidence(example, exampleContext).errors, []);
});

// 이어받기 기준 SHA부터 후보까지의 변경 파일과 그 시점 기능 목록을 Release 검증과 로컬 CLI가 같은 기준으로 읽는다.
const carriedDocument = (changes = {}, baselineSha = BASE) => evidence({
  runs: [run('dev-full', 'godot-editor', ['create', 'settings', 'store', 'ads'], { executor: 'review-agent' })],
  carriedForward: [{ featureId: 'purchase', baselineSha, verifiedAt: '2026-10-01T00:00:00Z', evidence: ['https://example.com/device-purchase'] }],
  ...changes,
});
const carriedGitHub = (options = {}) => fakeGitHub({ document: carriedDocument(), testPlan: plan({ level: 'L3' }), ...options });
test('Release verifier carries an unaffected foundation feature forward from the compared baseline', async () => {
  const api = carriedGitHub();
  assert.equal((await verify(api)).ok, true);
  assert.ok(api.calls.some(url => url.endsWith(`feature-inventory.json?ref=${BASE}`)));
  assert.ok(api.calls.some(url => url.endsWith(`/compare/${BASE}...${SHA}`)));
});
for (const [name, compare, error] of [
  ['a renamed purchase file', { status: 'ahead', files: [{ filename: 'src/billing/a.ts', previous_filename: 'src/purchase/a.ts' }] }, /CARRY_FORWARD_AFFECTED purchase/u],
]) {
  test(`Release verifier reruns the foundation feature for ${name}`, async () => {
    await assert.rejects(verify(carriedGitHub({ compare })), error);
  });
}
// compare가 답하지 못하면 두 커밋의 트리를 비교한다(#362).
const manyFiles = { status: 'ahead', files: Array.from({ length: 300 }, (_, i) => ({ filename: `src/create/${i}.ts` })) };
const flat = purchase => ({ entries: { 'docs': 'tree-docs', 'src/create/form.ts': `create-${purchase}`, 'src/purchase/a.ts': purchase } });
for (const [name, compare] of [['a truncated comparison', manyFiles], ['a baseline that is not an ancestor', { status: 'diverged', files: [] }]]) {
  test(`Release verifier compares both trees for ${name}`, async () => {
    const same = carriedGitHub({ compare, trees: { [BASE]: { entries: { 'src/purchase/a.ts': 'x', 'src/create/form.ts': '1' } }, [SHA]: { entries: { 'src/purchase/a.ts': 'x', 'src/create/form.ts': '2' } } } });
    assert.equal((await verify(same)).ok, true);
    for (const after of [{ 'src/purchase/a.ts': 'y' }, {}, { 'src/moved/a.ts': 'x' }]) {
      const trees = { [BASE]: { entries: { 'src/purchase/a.ts': 'x' } }, [SHA]: { entries: after } };
      await assert.rejects(verify(carriedGitHub({ compare, trees })), /CARRY_FORWARD_AFFECTED purchase/u, JSON.stringify(after));
    }
  });
}
test('a truncated tree is read folder by folder, only where the hashes differ', async () => {
  const trees = purchase => ({
    [BASE]: { truncated: true, entries: { docs: 'tree-docs', src: 'tree-src-1', 'gone': 'tree-gone' } },
    [SHA]: { truncated: true, entries: { docs: 'tree-docs', src: 'tree-src-2' } },
    'tree-gone': { entries: { 'old.txt': '1' } },
    'tree-src-1': { truncated: true, entries: { create: 'tree-create-1', purchase: 'tree-purchase-1' } },
    'tree-src-2': { truncated: true, entries: { create: 'tree-create-2', purchase: `tree-purchase-${purchase}` } },
    'tree-create-1': { entries: { 'a.ts': '1' } }, 'tree-create-2': { entries: { 'a.ts': '2' } },
    'tree-purchase-1': { entries: { 'a.ts': '1' } }, 'tree-purchase-2': { entries: { 'a.ts': '2' } },
  });
  const unaffected = carriedGitHub({ compare: manyFiles, trees: trees(1) });
  assert.equal((await verify(unaffected)).ok, true);
  assert.equal(unaffected.calls.some(url => /trees\/tree-(docs|purchase)/u.test(url)), false);
  await assert.rejects(verify(carriedGitHub({ compare: manyFiles, trees: trees(2) })), /CARRY_FORWARD_AFFECTED purchase/u);
});
for (const [name, trees] of [
  ['a denied tree', { [BASE]: 403, [SHA]: flat('x') }], ['a failed tree', { [BASE]: 502, [SHA]: flat('x') }],
  ['a missing candidate tree', { [BASE]: flat('x') }], ['a folder listing that stays truncated', { [BASE]: { ...flat('x'), always: true }, [SHA]: flat('y') }],
]) {
  test(`Release verifier stops on ${name} instead of guessing`, async () => {
    await assert.rejects(verify(carriedGitHub({ compare: manyFiles, trees })), error => !/CARRY_FORWARD/u.test(error.message));
  });
}
test('Release verifier reruns the foundation feature when the baseline commit is unknown', async () => {
  await assert.rejects(verify(carriedGitHub({ baselineKnown: false })), /CARRY_FORWARD_DIFF_UNAVAILABLE purchase/u);
});
test('local CLI compares the baseline with git in the product repository', () => {
  const dir = mkdtempSync(join(tmpdir(), 'development-evidence-carry-'));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  const write = (path, body) => { mkdirSync(join(dir, dirname(path)), { recursive: true }); writeFileSync(join(dir, path), body); };
  const commit = (path, body) => { write(path, body); git('add', '-A'); git('commit', '-qm', path); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q');
    write('docs/qa/feature-inventory.json', JSON.stringify(inventory()));
    write('src/purchase/a.ts', 'v1');
    const approved = commit(PLAN_PATH, JSON.stringify(plan({ level: 'L3' })));
    git('tag', 'v1.0.0');
    const unaffected = commit('src/create/form.ts', 'v1');
    const affected = commit('src/purchase/a.ts', 'v2');
    git('reset', '-q', '--hard', unaffected);
    const nonAscii = commit('src/purchase/결제.ts', 'v1');
    git('reset', '-q', '--hard', unaffected);
    for (let i = 0; i < 300; i += 1) write(`src/create/${i}.ts`, 'v1');
    const large = commit('src/create/last.ts', 'v1');
    git('reset', '-q', '--hard', unaffected);
    for (let i = 0; i < 150; i += 1) write(`src/create/r${i}.ts`, `r${i}`);
    const renameBaseline = commit('src/create/r-last.ts', 'r-last');
    mkdirSync(join(dir, 'src/create/moved'), { recursive: true });
    for (let i = 0; i < 150; i += 1) renameSync(join(dir, `src/create/r${i}.ts`), join(dir, `src/create/moved/r${i}.ts`));
    const renamed = commit('src/create/r-last.ts', 'r-last-2');
    const cli = (sha, from = approved) => {
      const now = Date.now(), at = ms => new Date(now - ms).toISOString();
      const document = carriedDocument({ sourceSha: sha, runs: [run('dev-full', 'godot-editor', ['create', 'settings', 'store', 'ads'],
        { executor: 'review-agent', sourceSha: sha, plannedAt: at(60000), startedAt: at(40000), completedAt: at(20000) })] }, from);
      document.carriedForward[0].verifiedAt = at(7200000);
      document.designs[0].approvedCommit = approved;
      const path = join(dir, '..', `${sha}.evidence.json`); writeFileSync(path, JSON.stringify(document));
      try {
        return spawnSync(process.execPath, [join(process.cwd(), 'scripts/release/verify-development-evidence.mjs'), '--file', path, '--repo', 'seorilabs/example', '--sha', sha,
          '--target', 'google-play', '--phase', 'before-build'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_ENV: '', GITHUB_OUTPUT: '' } });
      } finally { rmSync(path, { force: true }); }
    };
    const good = cli(unaffected);
    assert.equal(good.status, 0, good.stderr);
    for (const sha of [affected, nonAscii]) {
      const bad = cli(sha);
      assert.equal(bad.status, 1); assert.match(bad.stderr, /CARRY_FORWARD_AFFECTED purchase/u);
    }
    // 300개를 넘거나 기준이 조상이 아니어도 두 커밋을 직접 비교한다(#362).
    for (const [sha, from] of [[large, approved], [renamed, renameBaseline], [renamed, large]]) {
      const result = cli(sha, from);
      assert.equal(result.status, 0, result.stderr);
    }
    const moved = cli(renamed, nonAscii);
    assert.equal(moved.status, 1); assert.match(moved.stderr, /CARRY_FORWARD_AFFECTED purchase/u);
    const missing = cli(large, 'f'.repeat(40));
    assert.equal(missing.status, 1); assert.match(missing.stderr, /CARRY_FORWARD_DIFF_UNAVAILABLE purchase/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
