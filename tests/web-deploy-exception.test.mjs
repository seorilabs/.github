import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import Ajv2020 from "ajv/dist/2020.js";
import { parse } from "yaml";

const workflow = parse(await readFile("contracts/development-workflow.yaml", "utf8"));
const schema = JSON.parse(await readFile("contracts/development-workflow.schema.json", "utf8"));
const guide = await readFile("docs/agent-governance/development-workflow.md", "utf8");

test("근거 없는 웹 배포는 등록된 저장소의 main에만 허용한다", () => {
  const exception = workflow.webDeployException;
  assert.equal(exception.decisionStatus, "human_exception");
  assert.equal(exception.target, "web");
  assert.equal(exception.phase, "before-deploy");
  assert.equal(exception.developmentEvidence, "not-required");
  assert.deepEqual(exception.triggers, ["push-to-main", "dispatch-on-main", "schedule-on-main"]);
  assert.equal(exception.repositoryCi, "required");
  assert.deepEqual(exception.repositories, [
    "seorilabs/game-web",
    "seorilabs/firmdex",
    "seorilabs/franchise-view",
    "seorilabs/seoritales",
    "seorilabs/smash-and-slice",
  ]);

  const validate = new Ajv2020({ strict: true, validateFormats: false }).compile(schema);
  assert.equal(validate(workflow), true, JSON.stringify(validate.errors));
  for (const invalid of [
    { target: "service" }, { phase: "before-release" }, { repositoryCi: "optional" },
    { triggers: [...exception.triggers, "pull-request"] },
    { repositories: [...exception.repositories, "seorilabs/other"] },
  ]) {
    const copy = structuredClone(workflow);
    Object.assign(copy.webDeployException, invalid);
    assert.equal(validate(copy), false, JSON.stringify(invalid));
  }
});

test("개발 정본은 push-to-main 배포 예외와 그 범위를 설명한다", () => {
  assert.match(guide, /공개 웹 배포는 명시 dispatch 또는 tag에서만 실행하고 push-to-main은 정적 검사만 한다\. 아래 `webDeployException` 저장소만 다르다\./u);
  assert.match(guide, /`webDeployException`은 등록된 웹 저장소에만 적용한다\. 현재 등록은 `seorilabs\/game-web`, `seorilabs\/firmdex`, `seorilabs\/franchise-view`, `seorilabs\/seoritales`, `seorilabs\/smash-and-slice`다\./u);
  assert.match(guide, /등록되지 않은 저장소와 다른 마켓은 위 규칙대로 근거를 검증한다/u);
});
