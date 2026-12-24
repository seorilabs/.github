import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { evidence, inventory, plan, run } from './helpers/test-levels-fixture.mjs';

const VERIFIER = join(process.cwd(), 'scripts/release/verify-development-evidence.mjs');
const PLAN_PATH = 'docs/design/2026-10-14-example/test-plan.json';

test('the CLI writes one completion receipt, bounds it with --after, and hides payloads on failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'development-evidence-receipt-'));
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
  };
  const commit = files => {
    for (const [path, body] of Object.entries(files)) { mkdirSync(join(dir, dirname(path)), { recursive: true }); writeFileSync(join(dir, path), body); }
    git('add', '-A'); git('commit', '-qm', 'step'); return git('rev-parse', 'HEAD');
  };
  try {
    git('init', '-q');
    commit({ 'docs/qa/feature-inventory.json': JSON.stringify(inventory()), 'src/settings/screen.ts': 'v1' });
    git('tag', 'v1.0.0');
    const approved = commit({ [PLAN_PATH]: JSON.stringify(plan()) });
    const sha = commit({ 'src/settings/screen.ts': 'v2' });
    const now = Date.now(), at = ms => new Date(now - ms).toISOString();
    const document = evidence({ sourceSha: sha, runs: [run('dev-1', 'godot-editor', ['settings'], { sourceSha: sha, plannedAt: at(60000), startedAt: at(40000), completedAt: at(20000) })] });
    document.designs[0].approvedCommit = approved;
    const report = join(dir, '..', `${sha}.receipt.json`), output = join(dir, 'output');
    writeFileSync(report, JSON.stringify(document));
    const cli = (after, candidate = sha) => spawnSync(process.execPath, [VERIFIER, '--file', report, '--repo', 'seorilabs/example', '--sha', candidate,
      '--target', 'google-play', '--phase', 'before-deploy', '--after', after], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_ENV: '', GITHUB_OUTPUT: output } });
    try {
      const completedAt = document.runs[0].completedAt, receipt = `completed_at=${completedAt}\n`;
      const accepted = cli(completedAt);
      assert.equal(accepted.status, 0, accepted.stderr); assert.equal(readFileSync(output, 'utf8'), receipt);
      const old = cli(at(10000));
      assert.equal(old.status, 1); assert.match(old.stderr, /EVIDENCE_COMPLETION_BEFORE_BUILD/u);
      assert.equal(cli('bad-time').status, 1);
      const other = cli(completedAt, 'd'.repeat(40));
      assert.equal(other.status, 1); assert.match(other.stderr, /CANDIDATE_MISMATCH sourceSha/u); assert.doesNotMatch(other.stderr, /approvalEvidence|example\.com/u);
      assert.equal(readFileSync(output, 'utf8'), receipt);
    } finally { rmSync(report, { force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
