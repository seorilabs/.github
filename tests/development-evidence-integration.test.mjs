import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
function fakeGitHub({ document = evidence(), testPlan = plan(), missing = false, status = 200, duplicate = false, paginated = false, tag = 'v1.0.0', phase = 'before-build', extra = [], archives,
  compare = { status: 'ahead', files: [{ filename: 'src/create/form.ts' }] }, baselineKnown = true } = {}) {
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
  ['a baseline that is not an ancestor', { status: 'diverged', files: [] }, /CARRY_FORWARD_DIFF_UNAVAILABLE purchase/u],
  ['a truncated comparison', { status: 'ahead', files: Array.from({ length: 300 }, (_, i) => ({ filename: `src/create/${i}.ts` })) }, /CARRY_FORWARD_DIFF_UNAVAILABLE purchase/u],
]) {
  test(`Release verifier reruns the foundation feature for ${name}`, async () => {
    await assert.rejects(verify(carriedGitHub({ compare })), error);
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
    for (let i = 0; i < 150; i += 1) git('mv', `src/create/r${i}.ts`, `src/create/moved/r${i}.ts`);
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
    const truncated = cli(large);
    assert.equal(truncated.status, 1); assert.match(truncated.stderr, /CARRY_FORWARD_DIFF_UNAVAILABLE purchase/u);
    // Release compare처럼 이름 변경은 한 건으로 센다(151건 < 300).
    const renames = cli(renamed, renameBaseline);
    assert.equal(renames.status, 0, renames.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
