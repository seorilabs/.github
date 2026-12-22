import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import Ajv2020 from "ajv/dist/2020.js";
import { parse } from "yaml";

const workflow = parse(await readFile("contracts/development-workflow.yaml", "utf8"));
const schema = JSON.parse(await readFile("contracts/development-workflow.schema.json", "utf8"));
const guide = await readFile("docs/agent-governance/development-workflow.md", "utf8");

test("근거 없는 웹 배포는 game-web 매일 미니게임 예약 작업의 병합에만 허용한다", () => {
  const exception = workflow.scheduledWebDeployException;
  assert.equal(exception.decisionStatus, "human_exception");
  assert.equal(exception.target, "web");
  assert.equal(exception.phase, "before-deploy");
  assert.equal(exception.developmentEvidence, "not-required");
  assert.equal(exception.repositoryCi, "required");
  assert.equal(exception.otherMergesAndDispatch, "verify-development-evidence");
  assert.deepEqual(exception.tasks, {
    "seorilabs/game-web": { name: "Seori Arcade 미니게임 매일 추가 (game-web)", branchPrefix: "auto/mini-" },
  });

  const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(schema);
  assert.equal(validate(workflow), true, JSON.stringify(validate.errors));
  for (const invalid of [
    { target: "service" }, { phase: "before-release" }, { repositoryCi: "optional" },
    { otherMergesAndDispatch: "deploy" },
    { tasks: { ...exception.tasks, "seorilabs/other": { name: "다른 작업", branchPrefix: "auto/" } } },
    { tasks: { "seorilabs/game-web": { name: "다른 작업", branchPrefix: "auto/mini-" } } },
    { tasks: { "seorilabs/game-web": { name: exception.tasks["seorilabs/game-web"].name, branchPrefix: "" } } },
  ]) {
    const copy = structuredClone(workflow);
    Object.assign(copy.scheduledWebDeployException, invalid);
    assert.equal(validate(copy), false, JSON.stringify(invalid));
  }
});

test("개발 정본은 push-to-main 배포 예외와 그 범위를 설명한다", () => {
  assert.match(guide, /공개 웹 배포는 명시 dispatch 또는 tag에서만 실행하고 push-to-main은 정적 검사만 한다\. 아래 예약 작업 예외만 다르다\./u);
  assert.match(guide, /`scheduledWebDeployException`은 저장소, 예약 작업 이름, 작업 브랜치 접두사를 한 쌍으로 등록한 웹 저장소에만 적용한다/u);
  assert.match(guide, /다른 병합과 명시 dispatch는 위 규칙대로 근거를 검증한다/u);
});
