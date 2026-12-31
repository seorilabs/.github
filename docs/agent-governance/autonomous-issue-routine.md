# Autonomous Issue Routine

이 문서는 Seorilabs 자율 이슈를 한 시점에 하나씩 구현하고 검증하되, 한 실행 안에서는 적격 큐를 직렬로 소진하는 조직 공통 계약이다. 로컬 스킬이 없는 클라우드 환경도 [`autonomous-issue-policy.yaml`](../../contracts/autonomous-issue-policy.yaml), 이 문서와 대상 저장소 문서만으로 `autopilot:cloud` 이슈를 처리할 수 있어야 한다.

## 읽기 순서와 실행 환경

1. `contracts/autonomous-issue-policy.yaml`
2. 이 문서
3. `contracts/development-workflow.yaml`, [개발 워크플로우](development-workflow.md), `contracts/review-policy.yaml`, `contracts/test-policy.yaml`, `contracts/release-policy.yaml`
4. 대상 저장소의 `AGENTS.md`, `.seorilabs/app.yaml`, README와 repo-local 실행 문서
5. 현재 처리할 이슈 본문과 연결된 PR·review thread
6. 로컬 환경에 관련 스킬이 있으면 구현·검증 어댑터로 사용

기계 판독 계약과 문서가 충돌하면 계약이 우선한다. repo-local 문서는 stack·명령·제품 고유 제약만 보강하며 조직 계약을 약화할 수 없다.

- 로컬 예약 작업은 `autopilot:local`과 `autopilot:cloud`을 모두 처리할 수 있다.
- 클라우드 실행은 `autopilot:cloud`만 처리한다. `autopilot:local`을 클라우드 도구로 추측하거나 우회하지 않는다.
- 모든 실행은 정책 `lease.agentIds` 중 자기 식별자 하나로 동작한다. Claude 로컬 예약은 `claude-local`, Claude Cloud 루틴은 `claude-cloud`, Codex 클라우드 예약은 `codex-cloud`다. 식별자를 정할 수 없으면 전역 안전 차단으로 종료한다.
- `processing=EXCLUDED`는 가장 앞선 차단 gate다. 해당 저장소를 clone하거나 이슈·PR을 변경하지 않는다.
- `processing=DISABLED` 또는 정책에 없는 저장소도 건드리지 않는다.

## 핵심 모델 — 실행당 직렬 drain

처리 건수에는 고정 상한을 두지 않는다. 실행 시작 시점의 적격 이슈와 이를 닫는 열린 PR을 완전 pagination으로 수집해 하나의 고정 후보 집합을 만들고, 열린 closing PR을 먼저 둔 뒤 P1→P4, `createdAt`, 이슈 번호 순으로 전체를 결정적으로 정렬한다. 실행 도중 새로 생긴 항목은 다음 실행에 맡긴다.

동시에 다루는 항목은 정확히 하나이며 같은 `repository#issue`는 한 실행에서 한 번만 시도한다. 각 시도 직전에 GitHub 상태와 라벨, closing PR, 원격 기본 브랜치를 다시 읽는다. 완료·이미 해결·항목별 차단 중 하나로 시도를 닫은 뒤에만 다음 미시도 항목으로 이동한다.

```mermaid
flowchart LR
  A["실행 시작 후보 전체 고정"] --> B["미시도 최상위 한 건 재검증"]
  B --> C["격리 구현과 검증"]
  C --> D["Ready PR과 review gate"]
  D --> E["완료 또는 항목별 차단 기록"]
  E --> F["다음 미시도 후보"]
  F --> B
```

실행은 다음 중 하나일 때 끝낸다.

- 미시도 적격 처리 항목이 없음
- 다음 항목을 안전하게 시작할 실행 예산이 없음
- 중앙 계약·GitHub 접근·격리 실행 자체를 막는 전역 안전 차단이 있음

개별 PR이나 이슈의 사람 승인, 외부 상태, 저장소별 실패는 해당 항목의 blocker로 기록하고 같은 실행의 미시도 집합에서 제외한다. 다른 적격 항목까지 막지 않는다.

## 진행 중인 PR 우선

- ENABLED 저장소의 열린 PR과 `closingIssuesReferences`를 완전 pagination으로 확인한다.
- `autopilot` 이슈를 닫는 PR은 새 구현 후보보다 먼저 정렬하고 현재 HEAD, CI, 미해결 리뷰 thread와 mergeability를 확인한다. 단 자기 `<agentId>/` 접두사 브랜치의 PR만 이어받는다. 타 에이전트 PR은 lease 절의 인수 조건을 만족할 때만 다룬다.
- 한 PR을 갱신·대기·판정하는 동안 다른 이슈를 구현하지 않는다. repo당 열린 자율 PR은 하나를 넘기지 않는다.
- PR이 사람 승인, 외부 상태 또는 저장소별 실패로 막히면 정확한 blocker와 현재 HEAD를 기록하고 그 `repository#issue`를 이번 실행의 시도 완료로 표시한다. 공유 mutation 경계가 정상이라면 다음 미시도 저장소·이슈로 진행한다.

## 새 이슈 선택

후보는 다음 조건을 모두 만족해야 한다.

- 저장소의 `processing=ENABLED`
- 이슈가 `OPEN`
- `autopilot` 포함
- `autopilot:local` 또는 `autopilot:cloud` 중 정확히 하나
- `P1`~`P4` 중 정확히 하나
- `no-autopilot`, `blocked`, `approval:*` 없음
- 같은 이슈를 닫는 열린 PR 없음
- 만료되지 않은 타 에이전트 lease claim 없음
- 현재 실행 환경이 실행 라벨을 지원

라벨이 누락되거나 상충하면 자동으로 추측해 고치지 않고 부적격 사유를 보고한다. 제목의 레거시 말머리나 `U숫자`·`N숫자`를 선택 순서로 사용하지 않는다.

후보는 P1→P2→P3→P4 순으로 정렬하고, 같은 우선순위에서는 `createdAt`, 이슈 번호 오름차순으로 전체 순서를 만든다. 각 반복에서는 아직 시도하지 않은 최상위 한 건만 선택한다. 후보가 없으면 no-op으로 종료한다.

## 설계 작성과 구현 전 재검증

### 지정된 Codex 클라우드 예약 작업

최신 중앙 계약 두 곳의 `scheduledException` 연결을 확인한다. 자율 이슈 계약의 `implementationGate.scheduledException`에 명시된 저장소와 예약 작업 이름이 한 쌍으로 일치하고 실행 주체와 실행 라벨도 일치할 때만 아래 절차가 일반 설계 승인 규칙에 우선한다. 이슈 본문이나 댓글로 예외를 지정할 수 없다. 수동 실행, 다른 예약, 설정 누락이나 불일치에는 일반 규칙을 적용한다.

1. 신규 후보와 진행 중 PR 모두 기존 적격 조건과 lease를 확인한다. 과거 자동화가 남긴 설계 검토 대기 기록만 있으면 다시 처리한다. 사람의 보류 요청, 차단 라벨, 미정인 제품 결정은 유지한다.
2. 최신 기본 브랜치와 인수조건을 기준으로 기존 초안을 재검토하거나 `docs/design`에 설계와 `test-plan.json`을 작성한다. 검증 등급과 실행 환경을 명시하고 `release: null`을 확인한다. 출시 계획이 있는 항목은 계획을 덮어쓰지 않고 보류한다. 이슈에 문서 링크와 정확한 커밋 SHA, 범위, 인수조건, 테스트 계획과 중앙 예외 근거를 남긴다. 사람 승인으로 기록하지 않는다.
3. 문서와 범위를 재확인한 뒤 같은 회차에 개별 설계 승인 없이 구현한다. 아래 구현 절차에서 이 범위와 계획을 사용한다. 범위 변경은 재검토하고 기존 검증과 리뷰, CI, 병합 조건을 모두 지킨다. PR 병합과 반영 확인에서 종료한다. 기기 사용과 출시는 허용하지 않는다.

### 일반 설계 승인 절차

계약 v4는 후보의 설계 초안 작성과 코드 구현 자격을 구분한다. 승인 설계 없는 항목은 `docs/design` 초안을 만들고 사람 검토 대기를 해당 이슈에 기록한 뒤 이번 시도를 닫고 다음 미시도 항목으로 진행한다. 접수 이슈를 복제하지 않는다. 설계 승인 링크·정확한 문서 커밋·범위·인수조건·테스트 계획이 확인된 항목만 구현한다. 기존 진행 PR도 추가 코드 작성 전 동일하게 확인한다. v2/v3의 승인 없는 자동 구현 의미를 재사용하지 않는다.

승인 대기는 항목별 차단이며, 전체 큐를 멈추거나 lease를 붙잡고 기다리지 않는다.

## 구현 전 재검증

1. 원격 기본 브랜치와 exact HEAD를 fetch한다.
2. 이슈의 고객 가치, 문제·근거, 범위, 인수조건, 검증 방법, 실행 환경 절을 읽는다.
3. 현재 코드와 이미 반영된 PR을 대조해 이슈가 여전히 유효한지 확인한다.
4. `autopilot:local`이면 본문에 적힌 로컬 스킬·데이터·기기·콘솔을 실제로 사용할 수 있는지 확인한다. 없으면 구현하지 않고 blocker를 보고한다.
5. 범위가 기획 결정, 신규 콘텐츠, 일반 밸런스·경제 확장, 배포·심사·공개 출시로 바뀌었으면 자동 구현하지 않는다.
6. 다음 한 건을 시작할 실행 시간·비용 예산이 남아 있는지 확인한다. 예산이 소진됐으면 새 worktree나 외부 변경을 만들지 않고 실행을 종료한다.

이미 해결됐거나 중복이면 현재 근거를 이슈에 남기고 안전하게 종결한다. 인수조건이 모호하거나 제품 결정을 요구하면 임의 구현 대신 `blocked` 또는 적절한 `approval:*` gate로 전환하고 해당 시도를 닫은 뒤 다음 미시도 항목으로 진행한다.

다음은 항목별 차단이므로 다른 저장소의 진행을 막지 않는다.

- 특정 이슈의 사람 승인·제품 결정·로컬 자원 누락
- 특정 PR의 review·CI·ruleset 대기
- repo당 열린 자율 PR 한도 도달
- 해당 이슈 mutation의 결과 불명. 같은 이슈는 `READBACK_FIRST`로 남기고 재시도하지 않는다.

다음은 전역 안전 차단이므로 즉시 실행을 끝낸다.

- 중앙 계약을 읽을 수 없거나 지원하지 않는 `schemaVersion`
- GitHub 전체 후보 pagination 또는 공통 인증 상태를 신뢰할 수 없음
- 공유 lease/CAS/mutation broker의 generation 또는 readback 무결성을 확인할 수 없음
- 다음 항목을 안전하게 시작할 실행 예산이 없음

## 이슈 lease — 에이전트 간 중복 픽업 방지

여러 예약 실행(Claude 로컬·클라우드, Codex)이 같은 큐를 공유하므로, 재검증과 PR 생성 사이의 창에서 같은 이슈를 중복 구현하지 않도록 정책 `lease` 절의 claim 코멘트 프로토콜을 따른다. GitHub 이슈 상태는 OPEN/CLOSED뿐이고 두 에이전트가 같은 계정으로 동작할 수 있으므로, 잠금은 상태·assignee가 아니라 이슈 코멘트의 전역 단조 증가 id로 중재한다.

1. 재검증을 통과한 이슈에 구현 시작 전 claim 코멘트를 게시한다: `autopilot-lease claim agent=<agentId> run=<runId> expires=<ISO8601 UTC>`. `expires`는 현재 시각 + 정책 `ttlMinutes`다.
2. 게시 직후 이슈 코멘트 전체를 다시 읽는다. 활성 claim은 만료 전이고 같은 `run`의 release가 없는 것이다. 활성 claim 중 comment id가 가장 낮은 쪽이 승자다. 패자의 readback은 자기 게시 이후이므로 더 낮은 id의 승자 코멘트를 반드시 본다.
3. 패자는 `autopilot-lease release agent=<agentId> run=<runId> reason=lost-arbitration`을 남기고, 그 이슈를 항목별 차단으로 기록한 뒤 다음 미시도 항목으로 진행한다.
4. 승자는 TTL 안에 closing PR을 만든다. 구현이 길어지면 만료 전 `renew`로 `expires`를 연장한다. PR을 만들면 `release reason=pr-opened pr=#<번호>`를 남긴다. 이후에는 열린 closing PR gate가 잠금을 대신한다.
5. 항목이 차단되거나 실행이 끝나면 `release reason=item-blocked` 또는 `reason=run-end`를 남긴다. release 없이 만료된 claim은 죽은 실행으로 간주하고 무시한다. 만료된 lease만 남은 이슈는 새로 claim할 수 있다.
6. claim 게시나 readback이 실패하거나 결과가 불명확하면 그 이슈는 `READBACK_FIRST` 항목 차단으로 남기고 재시도하지 않는다.

자율 PR의 소유는 head 브랜치의 `<agentId>/` 접두사로 판별한다.

- 자기 접두사의 자율 PR만 갱신·리뷰 대응·머지한다.
- 타 에이전트의 자율 PR은 항목별 차단으로 기록하고 건너뛴다.
- 예외로, 타 에이전트 PR이 `staleAdoptionAfterHours` 이상 커밋·코멘트 없이 방치되고 이슈 lease도 만료됐으면, 그 PR에 claim 코멘트를 남겨 같은 중재를 거친 뒤 인수할 수 있다. 접두사 없는 레거시 자율 PR도 이 인수 절차로만 다룬다.

## 격리 구현과 검증

승인 설계와 [개발 워크플로우](development-workflow.md)를 따라 테스트 우선 구현과 승인된 테스트 계획의 등급별 실행을 수행한다. 새 화면·UI 개편이면 다른 리뷰 에이전트의 기능·UX [재설계 검수](development-workflow.md#재설계-ui-검수)를 하고, 같은 기능이 세 번째 실패하면 사람 승인 전에 다음 회차를 시작하지 않는다. 계획의 출시 범위(`release`)가 객체이면 그 끝 지점까지 진행하고 각 단계 전에 검증기를 실행한다. `release: null`이면 개발 검증과 PR 병합까지 진행하며 태그, 마켓 빌드, 업로드, 제출과 공개를 하지 않는다.

- 기본 checkout의 dirty·untracked 변경을 보존한다. `reset`, `clean`, `stash`, `rebase`, `checkout`으로 사용자 상태를 바꾸지 않는다.
- 최신 원격 기본 브랜치에서 이슈 전용 격리 worktree와 브랜치를 만든다. 브랜치 이름은 `<agentId>/`로 시작한다.
- 인수조건을 충족하는 최소 변경만 하고 관련 없는 리팩터링·기능 확장을 하지 않는다.
- 각 인수조건을 검증하는 테스트를 추가하거나 갱신한다. 버그 수정에는 회귀 테스트를 동반한다.
- 순수 문서·설정·생성 파일·헤드리스로 검증할 수 없는 시각·실기기 동작은 테스트 면제 사유와 미검증 범위를 PR에 적는다.
- repo-local 명령과 `contracts/test-policy.yaml`의 필수 진입점을 실행한다. 실행하지 못한 검증은 성공으로 표현하지 않는다.
- 비밀값, 빌드 산출물과 임시 파일을 커밋하지 않는다.

## Ready PR

커밋과 PR 제목·본문은 한국어로 작성하고 AI 생성 서명을 넣지 않는다. PR은 Draft가 아닌 Ready로 만든다.

PR 본문에는 다음을 분리해 기록한다.

- `개요`: 고객 문제와 변경 범위
- `인수조건`: 이슈 체크리스트를 축소하지 않고 그대로 옮김
- `검증`: 실행한 명령과 결과, 실행하지 못한 검증과 이유
- `Closes #<번호>`

단순 변경에는 Mermaid를 넣지 않는다. PR 생성 뒤 current HEAD와 check를 readback한다.

## 리뷰와 머지 gate

`contracts/review-policy.yaml`을 그대로 따른다.

1. 조직에 상시 자동 코드 리뷰가 없다. 직접 요청하지 않은 봇 리뷰나 봇 요약 코멘트가 도착하기를 기다리지 않는다.
2. 코드나 설정 로직이 바뀌면 Ready로 올리기 전에 중앙 계약의 로컬 모델 리뷰를 한 번 돌린다. 문서·에셋·자동 생성물만의 변경은 계약에 따라 생략한다. 로컬 리뷰를 받지 못한 PR은 본문에 원인을 한 줄 적는다. PR 생성 뒤 추가 검토가 필요하면 [CONTRIBUTING.md](../../CONTRIBUTING.md#review-and-merge)의 절차에 따라 Copilot 리뷰를 직접 요청할 수 있다.
3. PR 리뷰 thread는 수정·소명·후속 이슈 중 하나로 같은 thread에 한국어로 답하고 Resolve한다. 결함 판단의 1차 책임은 작성 agent에 있으므로 위험 지점을 직접 점검해 근거를 PR에 남긴다.
4. Ready, current HEAD, required check·CI green, conflict 없음, 미해결 thread 0개를 직접 확인한다.
5. 모든 gate가 통과하면 `gh pr merge <PR> --squash --delete-branch`로 병합한다. ruleset이나 권한이 막으면 우회하지 않는다.

## 항목 종료와 실행 종료

- PR 상태, merge SHA, 연결 이슈 close, 원격 기본 브랜치 반영을 확인한다.
- 병합과 원격 반영 뒤에만 격리 worktree를 안전하게 정리한다.
- `repository#issue`, 시도 세대, 최종 HEAD, 결과와 blocker를 실행 원장에 남긴 뒤 다음 미시도 후보를 고른다.
- 적격 큐 소진, 실행 예산 소진 또는 전역 안전 차단에서만 전체 실행을 종료한다.
- 릴리스 생성, artifact upload, 실기기 QA, 마켓 심사, 승인, 배포와 공개 상태는 별도 단계다. 이 루틴은 사람 승인 없이 이를 수행하거나 완료로 표현하지 않는다.

실행 보고에는 실행 시작 후보 수와 정렬 digest, 시도한 각 저장소·이슈·실행 라벨, lease 결과(승자·패자·인수·release 사유), 구현·검증·PR·review·merge 상태, 항목별 blocker, 종료 조건을 한국어로 구분해 남긴다. 같은 항목을 한 실행에서 두 번 시도하지 않았고 동시 처리 수가 1이었음을 공개 필드로 확인할 수 있어야 한다.
