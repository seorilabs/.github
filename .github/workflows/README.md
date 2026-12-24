# Seorilabs org 재사용 워크플로우

이 디렉터리는 org 전 repo가 공유하는 **재사용 워크플로우(`workflow_call`)** 다. 로직은 여기 한 곳에만 두고, 각 repo는 얇은 caller(`.github/workflows/*.yml`)로 호출한다.

신규 caller의 규범 정본은 [`contracts/release-policy.yaml`](../../contracts/release-policy.yaml)이며 테스트·리뷰 계약은 각각 [`contracts/test-policy.yaml`](../../contracts/test-policy.yaml), [`contracts/product-verification.yaml`](../../contracts/product-verification.yaml), [`contracts/review-policy.yaml`](../../contracts/review-policy.yaml)을 따른다. 기존 [`org-cicd-release-system.md`](../../docs/ci-cd/org-cicd-release-system.md)는 현행 워크플로우를 이관하기 위한 legacy 참고 문서다.

`.github` repo가 **public**이라 private repo에서도 참조 가능하다.

## 원칙

- **main 병합/PR = 정적 게이트만**(lint/typecheck/test/style + 정적 게이트). 무거운 빌드/배포 금지.
- **마켓 업로드 = 명시적 Release/Tag 기준.** merge마다 자동 태깅 금지.
- **러너**: AIT·Godot·web·lint/test → `seorilabs-x64`(ARC, 전용 CI 노드 seori-m6-01). Android AAB·Play → `ubuntu-latest`. Apple archive·App Store 업로드 → public hosted macOS/private Xcode Cloud. public PR job은 ARC 금지.
  - **public repo는 ARC를 아예 쓸 수 없다.** org runner group이 전부 `allows_public_repositories: false`라 public repo가 ARC 라벨을 요청하면 job이 실패하지 않고 큐에 영원히 남는다. 중앙 workflow는 `github.event.repository.visibility == 'public'`으로 `ubuntu-latest`에 폴백하고, caller가 `runs_on`을 넘기는 workflow는 caller가 같은 조건을 쓴다. public repo의 GitHub-hosted 표준 러너는 분당 과금이 없으므로 이 폴백이 Actions 쿼타 보호 경로이기도 하다.
  - ARC 러너를 프로덕션 노드(rpi5)에 두지 마라. rpi5는 백오피스와 MySQL을 함께 이고 있어, CI 러너의 메모리 피크가 노드 전역 OOM을 일으켜 프로덕션을 끌어내린 전례가 있다(2026-09-17~18, 23시간에 6회).
- **호출 계약**: reusable workflow는 `@main`으로 호출하고, secret은 `workflow_call.secrets`에 선언한 이름만 명시적으로 전달한다.
- **아티팩트 retention = 3.**
  Docker 자동 build record도 `DOCKER_BUILD_RECORD_RETENTION_DAYS: "3"`을 명시한다.
  미지정 또는 `0`은 저장소·조직 기본 보존 기간을 사용하므로 허용하지 않는다.
- **RN 공개 npm SDK 소비**: `rn-static-checks-v2.yml`은 기본 npm 레지스트리와 프로젝트의
  명시적 `.npmrc`를 따르며 `@seorilabs` scope를 GitHub Packages로 덮지 않는다.
- **배포 caller 권한**: `rn-build-ait`, `rn-deploy-ait`, `rn-deploy-google-play`, `rn-deploy-app-store`,
  `godot-deploy-ait`, `godot-deploy-app-store`는 최상위 `permissions`를 선언하지 않고 caller 권한을 물려받는다.
  caller는 아래 최소 권한만 명시하고 쓰기 권한을 더하지 않는다. CI 실행을 개발 검수 근거로 쓰는 앱만
  `actions: read`를 더한다.

  | workflow | 최소 권한 |
  |---|---|
  | `rn-build-ait`, `rn-deploy-app-store`, `godot-deploy-ait`, `godot-deploy-app-store` | `contents: read` |
  | `rn-deploy-ait` | `contents: read`, `packages: read` |
  | `rn-deploy-google-play` | `contents: read`, `id-token: write`, `packages: read` |
- **RN private GitHub Packages 소비**: caller는 `permissions.packages: read`를 선언한다.
  기존 GitHub Packages tarball을 위해 `npm.pkg.github.com` 호스트에만 적용되는 인증
  자리표시자를 제공한다. 해당 userconfig와 `github.token`은 install·audit 단계에만
  전달하며 rebuild·test에는 전달하지 않는다. Godot v2의 registry 설정은 기존대로 유지한다.

## 워크플로우 목록

| 파일 | 용도 | 러너 |
|---|---|---|
| `rn-static-checks-v2.yml` | Fleet RN 고정 품질 게이트와 provenance | private ARC, public ubuntu |
| `godot-product-verification-v1.yml` | 고정된 기능·회귀·UI 계약을 실행하는 Godot EVALUATE gate | private ARC, public ubuntu |
| `rn-static-checks.yml` | RN/Node 정적 게이트(명령 주입) | ARC(또는 ubuntu) |
| `rn-build-ait.yml` | RN `.ait` 후보 산출물 빌드(배포 없음) | ARC 또는 x64 Linux |
| `godot-checks.yml` | Godot import→compile→smoke | ARC(또는 ubuntu) |
| `godot-pages.yml` | Godot Web export + Pages 배포 | ARC(또는 ubuntu) |
| `release-tag.yml` | 지정 commit에 명시적 SemVer 태그 생성 + 원장에서 Android versionCode 할당(atomic push) | Seorilabs private ARC, 그 외 ubuntu |
| `init-release-version-ledger.yml` | 저장소별 `release-version-ledger` 브랜치 초기화(저장소당 한 번, 기본 dry_run) | Seorilabs private ARC, 그 외 ubuntu |
| `record-ios-build-observation.yml` | Xcode Cloud build number 관측값을 원장 `ios` 구획에 기록 | ARC |
| `resolve-release-version.yml` | 앱별 custom build 경로용 태그→binding 해석 | private ARC, public ubuntu |
| `promote-google-play.yml` | 재빌드 없이 지정 versionCode 하나만 트랙 승격. 원본과 대상 트랙이 같으면 그 트랙의 릴리스 상태만 변경 | ARC |
| `rn-deploy-ait.yml` | RN .ait build + AppsInToss deploy | ARC |
| `godot-deploy-ait.yml` | Godot web→wrapper→AppsInToss deploy | private ARC, public ubuntu |
| `rn-deploy-google-play.yml` | RN 서명 AAB + Google Play 업로드 | `ubuntu-latest` |
| `godot-deploy-google-play.yml` | Godot 서명 AAB + Google Play 업로드 | `ubuntu-latest` |
| `rn-deploy-app-store.yml` | RN xcarchive + App Store Connect 업로드 | 기본 `macos-26`, 중앙에서 승인한 가로세로 낱말 퍼즐이 `use_xcode_27`을 켜면 `xcode-27` |
| `godot-deploy-app-store.yml` | Godot xcarchive + App Store Connect 업로드 | `macos-26` |
| `cleanup-actions-storage.yml` | 아티팩트/캐시 정리 | ARC |

Google Play 폐쇄 테스트 그룹 연결과 승인된 테스터 운영 절차는 [Google Play 폐쇄 테스트 운영](../../docs/ci-cd/google-play-closed-testing.md)을 따른다.

태그 발급과 버전 원장 초기화는 Seorilabs 소유 private 저장소만 조직 ARC를 사용한다.
외부 조직에서 public reusable workflow를 소비하는 private 저장소와 public 저장소는
caller의 GitHub-hosted Linux를 사용한다. 조직 실행기·WIF·마켓 권한을 외부 저장소에
부여하는 변경은 아니다. 다른 작업의 실행기 정책은 각 workflow 정본을 따른다.

## @ref 정책

- 모든 caller는 **`@main`**으로 호출한다. 중앙 정본이 곧 실행되는 정의다.
- caller를 SHA에 고정하지 않는다. 고정하면 중앙 변경 한 번마다 저장소 수만큼 PR이 따라붙고, 어느 저장소가 무슨 버전으로 도는지 알 수 없게 된다.
- 중앙 workflow 변경은 계약·정적 검증을 통과한 뒤 main에 병합하면 전 저장소에 즉시 반영된다. 되돌릴 때는 중앙에서 revert 한 번으로 전부 복구한다.

신규 Fleet caller는 trusted approval signer와 registry readback을 가진 GitHub App reconciler가
[`repo-contract`](../../packages/repo-contract/) library generator로만 만든다.
JS와 Godot v3 static caller는 source/config snapshot을 포함하지 않는다. `github.workflow_ref`로 caller를,
`job.workflow_ref`·`job.workflow_sha`로 called reusable workflow를 구분하고, push·dispatch는
event SHA에 결합한다. PR query는 merge SHA와 base SHA를 분리하고 Backoffice가 open PR의
base/head repository·ref·base SHA·merge SHA를 trusted GitHub App readback으로 exact 검증한다.
불일치와 stale readback은 OIDC-only job에서 fail-closed한다.
따라서 caller 설치 커밋이나 다음 main 커밋이 embedded SHA를 stale하게 만들지 않는다.
called workflow 경로는 JS profile과 npm/pnpm 또는 Godot profile과 null package manager 조합에
exact하게 묶는다. 기존 Godot v2와 WorkflowBundle v4.1은 변경하지 않는다. AIT build profile은
public stable tag와 peeled commit을 exact match하는 GitHub-hosted build-only 경로를 포함하지만
promotion scope와 public Backoffice runtime readback이 준비되기 전에는 caller를 만들지 않는다.
AIT upload는 같은 parent run의 `ait-build` 성공, checksum provenance, `apps-in-toss` Environment
bootstrap·approval, broker 내부 SHA-pinned trusted adapter가 모두 필요하다. 현재 adapter가 없어
v2 workflow는 caller가 runner, install 명령, check 명령을 넘길 수 없고 public repository를
ARC에서 중앙 차단한다. 기존 명령 주입형 workflow는 consumer shadow parity가 끝날 때까지만
유지하며 신규 caller에서 사용하지 않는다.

GitHub Jobs API의 물리 check 이름은 reusable workflow 특성상 `<caller job> / <called job>`이다.
따라서 Fleet ruleset이 요구할 final evidence check는 `Org Contract / Org Contract`이며,
`Fleet Quality` 실패·취소도 이 final job이 fail-closed로 반영한다. 단독 `Org Contract`는
workflow/caller의 표시 이름일 뿐 required status check 이름으로 사용하지 않는다.

## secrets / variables 계약

`secrets: inherit`는 신규·이관 caller에서 금지한다. 재사용 워크플로우는 필요한 이름을 `on.workflow_call.secrets`에 선언하고 caller는 같은 이름을 하나씩 매핑한다. 아래 목록은 현재 이관할 logical name inventory이며 값의 정본은 저장소가 아니다.

- **org secrets**(공통): `APPS_IN_TOSS_API_KEY`, `APPLE_DISTRIBUTION_CERTIFICATE_BASE64`, `APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD`, `APPLE_KEYCHAIN_PASSWORD`, `APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_PRIVATE_KEY_BASE64`, `GOOGLE_PLAY_UPLOAD_KEYSTORE_BASE64`, `GOOGLE_PLAY_UPLOAD_KEYSTORE_PASSWORD`, `GOOGLE_PLAY_UPLOAD_KEY_PASSWORD`.
- **org variables**: `APPLE_TEAM_ID`, `GOOGLE_PLAY_UPLOAD_KEY_ALIAS`, `GOOGLE_WORKLOAD_IDENTITY_PROVIDER`.
- **repo 레벨(앱 특화)**: `APPLE_PROVISIONING_PROFILE_BASE64`, `FIREBASE_ANDROID_GOOGLE_SERVICES_JSON_BASE64`, `FIREBASE_IOS_GOOGLE_SERVICE_INFO_PLIST_BASE64`, (var) `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL`.
- **GitHub Environments**: `apps-in-toss`, `google-play`, `app-store`(보호 규칙/감사).

Apple signing과 인증은 private의 Xcode Cloud와 public의 GitHub `app-store` environment로 분리한다. 아래 GitHub App Store Secret·workflow는 public archive·upload 경로다. private에서 실행하려 하면 명시적으로 차단한다.

WorkflowBundle v4 Android build-only 경로는 GitHub secret을 받지 않는다. `internal`
Environment에서 공개 identity인 `GOOGLE_WORKLOAD_IDENTITY_PROVIDER`,
`SEORI_CLOUD_BUILD_SUBMITTER_SERVICE_ACCOUNT`,
`SEORI_CLOUD_BUILD_EXECUTOR_SERVICE_ACCOUNT` 변수만 읽고 WIF로 `seorilabs-ci`에 제출한다.
중앙 zero-touch reconciler는 세 변수를 trusted public catalog와 exact match한 뒤 WIF binding과
같은 logical credential revision으로 먼저 설정하고 provider readback까지 완료한다.
Cloud Build 실행 SA의 Secret Manager 단위 IAM은 별도 credential binding이 관리하며 Play
publisher 권한을 가져서는 안 된다. GitHub OIDC 조건은 숫자 repository ID와 중앙
`job_workflow_ref`의 full SHA를 pilot별 쌍으로 제한해 교차 조합을 거부한다.

## caller 표준 contract (repo가 제공)

- 버전 리졸버는 caller가 제공하지 않는다. 재사용 워크플로우가 called-workflow exact SHA로
  `seorilabs/.github`를 받아 `scripts/release/resolve-release-version.mjs`를 실행하고,
  릴리즈 태그에서 `version_name`, `android_version_code`, `apple_marketing_version`,
  `apple_build_number`, `release_name`을 파생한다. 저장소 로컬
  `scripts/resolve-release-version.mjs`와 caller `version_name`/`version_code`/`version_script`
  입력은 제거됐다. 계약은 [`contracts/release-version-authority.yaml`](../../contracts/release-version-authority.yaml).
- Android: `apps/mobile/android`(또는 `android`)/`gradlew :app:bundleRelease -PversionNameOverride -PversionCodeOverride`.
- Google Play 업로드: exact central SHA의 `scripts/release/upload-google-play-aab.py`.
  두 도구 모두 `--aab-path`로 받은 **검증된 파일 하나만** 업로드한다. 스스로 AAB를 탐색하지 않는다.
  워크플로우는 업로드 직전에 그 경로의 sha256을 다시 계산해 대조하고(post-export/readiness 이후),
  검증된 파일이 있는 디렉터리에 `.aab`가 하나뿐인지 확인한다. 도구는 `SEORI_EXPECTED_AAB_SHA256`과
  `SEORI_EXPECTED_ANDROID_VERSION_CODE`를 필수로 요구하고, AAB manifest package가 Backoffice
  BuildTarget package와 다르면 provider 호출 전에 차단한다.
- 승격 caller 권한: `contents: read`, `actions: read`, `id-token: write`를 명시한다.
  실제 CI 실행 조회에 Actions 읽기가 필요하다. 기존 caller를 먼저 보완·검증·병합한 뒤
  중앙 reusable의 권한 상한을 올린다. 이관하지 않은 caller가 있으면 중앙 변경을 병합하지 않는다.
- 트랙 승격: `promote-google-play.yml`은 태그에서 파생한 versionCode를 `--promote-version-code`로
  넘긴다. 트랙의 "최신 build"를 승격하지 않는다.
- 트랙 상태 변경: `from_track`과 `to_track`이 같으면 업로더의 `--set-track-status` 모드로 간다.
  이미 그 트랙에 있는 build의 릴리스 상태만 바꾸고 AAB를 다시 올리지 않는다. versionCode는
  한 번 쓰면 재사용할 수 없어서, `draft`로 올라가 테스터에게 닿지 않는 build는 재업로드로 풀 수
  없고 이 경로가 유일한 복구 수단이다. 트랙에 있던 릴리스 이름과 출시노트는 보존한다.
- `release_status` 기본값은 `completed`다. `draft`는 트랙에 올라가고도 테스터에게 가지 않아,
  올려둔 것을 잊으면 테스터가 옛 build에 묶인다. `draft`가 필요하면 caller가 명시한다.
- AppsInToss 배포: 저장소 `deploy` 스크립트는 워크플로우가 준 `--memo`와 `--location`을 **그대로**
  전달한다. memo에는 태그 파생값과 artifact sha256이 들어 있어 다시 만들거나 자르면 대조가 깨지고,
  `--location`은 검증된 exact absolute 경로다.
  중앙 authority는 AppsInToss의 120자 제한을 맞추며 tag·source SHA·artifact digest를 우선
  보존하고, 선택 운영 메모만 줄임표로 자른다.
- 릴리스 번호: Android `versionCode`는 태그에서 파생하지 않는다. `release-tag.yml`이 저장소의
  `release-version-ledger` 브랜치에서 `lastVersionCode + 1`로 할당하고, 원장 갱신과 태그 생성을
  한 번의 atomic push로 묶는다. `release-tag.yml` caller가 있는 저장소는
  `init-release-version-ledger.yml` caller도 있어야 한다.
  ([릴리스 번호 원장](../../docs/ci-cd/release-version-ledger.md))
- 러너: `release-tag.yml`, `init-release-version-ledger.yml`, `promote-google-play.yml`은 seorilabs
  조직의 private 저장소에서만 `seorilabs-x64`를 쓰고, public 저장소와 seoleeapps 같은 다른 조직
  저장소는 `ubuntu-latest`로 중앙이 판정한다(ARC 러너 그룹이 둘 다 받지 않는다). Godot Play와 RN
  Play은 `ubuntu-latest`로 고정한다. 어느 쪽도 caller가 러너를 선택하는 `runs_on` 입력은 없다.
- Godot export preset: 버전 주입 대상과 `godot --export-release` 대상이 같은 preset이어야 한다.
  Google Play는 `android_export_preset`(기본 `Android`), App Store는 `ios_export_preset`으로 명시한다.
- Godot Android에서 import 전 공개 runtime config 복원이나 최종 AAB 정책 검사가 필요하면 각각 `prepare_project_script`, `post_export_validation_script`를 넘긴다. 후자에는 `AAB_PATH`, `ANDROID_VERSION_NAME`, `ANDROID_VERSION_CODE`가 전달된다.
- 결제 plugin·동적 Gradle preset처럼 중앙 direct export로 표현할 수 없는 Godot repo는 `build_script`를 넘긴다. 중앙이 태그 파생 `SEORI_RELEASE_*`와 exact `SEORI_ANDROID_AAB_OUTPUT`만 child process에 주입하고, upload와 provider API는 계속 중앙 workflow만 소유한다.
- Firebase 복원: `scripts/restore-mobile-firebase-config.mjs --android|--ios --require`.
- Godot web export: `scripts/export_godot_web.sh`.
- public GitHub App Store 경로의 Godot iOS: `scripts/ensure_godot.sh --with-export-templates`, `scripts/export_godot_ios.sh`(→ `<ios_output>.xcodeproj`). private 제품의 Xcode Cloud 훅은 별도로 확인한다.

## caller 예시

배포 예시는 named secret 계약 이관 후의 목표 형태다. 중앙 deploy workflow가 해당
`workflow_call.secrets`를 선언한 검증 SHA가 나오기 전에는 앱 caller에 적용하지 않는다.

### RN AIT 후보 빌드 (`.github/workflows/build-ait.yml`)

```yaml
name: Build Mini-app Candidate
on:
  workflow_dispatch:
    inputs:
      release_tag: { type: string, required: false, default: "" }
permissions:
  contents: read
jobs:
  build:
    uses: seorilabs/.github/.github/workflows/rn-build-ait.yml@main
    with:
      release_tag: ${{ inputs.release_tag }}
```

이 경로는 `.ait` artifact만 만들며 AppsInToss API를 호출하지 않는다. 실제 업로드는
아래 `rn-deploy-ait.yml` caller와 deployment 승인을 별도로 사용한다.

Android 후보 빌드는 별도 워크플로를 두지 않는다. `rn-deploy-google-play.yml`을
`upload: false`로 부르면 서명 AAB를 Actions artifact로만 남기고 Google Play API를
호출하지 않는다.

### RN 정적 게이트 (`.github/workflows/org-contract.yml`)

```yaml
name: Org Contract
on:
  pull_request:
  push: { branches: [main] }
  workflow_dispatch:
permissions:
  contents: read
  packages: read
concurrency:
  group: org-contract-${{ github.repository_id }}-${{ github.ref }}
  cancel-in-progress: true
jobs:
  org-contract:
    name: Org Contract
    uses: seorilabs/.github/.github/workflows/rn-static-checks-v2.yml@main
    with:
      package_manager: pnpm
      working_directory: .
```

이 파일은 사람이 복사하지 않고 GitHub App trusted executor가 검증된 APPROVED bundle에서
생성한다. stack 후보가 둘 이상이거나 exact `refs/heads/main` observation이 없으면 생성하지
않고 `needs_input`으로 멈춘다.

### Android build-only shadow caller

`generateAndroidBuildCaller`가 APPROVED bundle과 Backoffice resolved manifest에서만 만든다.
caller는 사용자 SHA 입력 없이 resolved manifest의 exact source SHA, 최소
권한, source SHA별 concurrency, full workflow SHA만 가진다. RN은 private Platform SDK를
받아야 하므로 `contents: read`·`id-token: write`·`packages: read`, Godot은
`contents: read`·`id-token: write`만 사용한다.
`secrets`, `runs-on`, `steps`, 임의 command 입력은 허용하지 않는다. 중앙 reusable workflow는
private repo에서만 digest-bound ARC image를 사용하고, Google WIF 전에 managed caller가
`.github/workflows/android-build-only.yml@refs/heads/main`인지 확인한 뒤 exact source
checkout과 tracked-secret scan 뒤 x64 Cloud Build로 제출한다. Cloud Build config는 digest로
고정한 builder, exact gcloud와 `scripts/build-android.sh`만 실행하며 AAB를 회수할 뿐 마켓
API를 호출하지 않는다. RN private SDK는 general runner에서 일회성 `github.token`으로 exact package만
content-addressed store에 채우고 token 비포함 검사를 통과한 store만 source archive에 싣는다.
Cloud Build는 이 store를 사용하지만 token이나 `.npmrc` credential은 받지 않는다.

현재 WorkflowBundle mode는 `SHADOW`이고 signed contract의 ruleset 의도는 `EVALUATE`다.
실제 보호 provider는 계정 capability readback으로 고른다. Enterprise는 조직 ruleset,
Team은 저장소별 `main` branch protection을 사용한다. Team SHADOW는 mutation 없이
desired/actual diff만 기록하고, 승인된 ACTIVE wave에서만 app ID가 고정된
`Org Contract / Org Contract`, strict/up-to-date와 최소 review 정책을
단조 강화한다. 기존 bypass, restriction 또는 더 강한 보호를 보존할 수 없으면
`HUMAN_DECISION_REQUIRED`로 멈춘다.

CANDIDATE bundle은 일반 generator에 넣지 않는다. 전용 trusted canary adapter가 Happy Farm
`1250442131`과 Lizard Tycoon `1265192029`에만 static 및 Android build-only caller 두 개를
생성한다. Android caller는 canary PR 자체의 제한된 `pull_request` trigger로 build evidence를
만들 수 있어 default branch에 workflow가 없을 때도 승격 deadlock이 생기지 않는다. PR보다
먼저 exact candidate central `job_workflow_ref`와 repo/source/plan에 묶인
`CANDIDATE_WIF_PREBIND` 5분·1회 승인을 CAS로 소비하고 shared WIF binding의 etag CAS와
readback을 완료한다. 중앙 callee는 일반 `main` caller 또는 고정 repository ID의 same-repo
canary PR, exact base source·merge ref·workflow execution SHA suffix만 허용한다.

### Xcode Cloud build-only contract

Apple은 GitHub macOS caller를 새로 만들지 않는다. `generateXcodeCloudRunContract`가 exact
repo/source SHA, WorkflowBundle digest, `ciBuildRuns.create`, profile별 `ci_scripts`,
idempotency key를 묶은 `contracts/xcode-cloud-run.schema.json` 문서를 만든다. product와
workflow ID는 자유 입력이 아니라 trusted Backoffice ExternalBinding readback에서 가져오며
`BUILD_ONLY` distribution과 observation ID를 함께 고정한다. Backoffice의 App Store Connect
adapter는 validator가 반환한 deep-frozen snapshot만 소비한다. 이 계약의 `marketUpload`은
`false`이며 심사 제출과 공개 배포는 별도 승인 gate다.

### RN AIT 배포 (`.github/workflows/deploy-apps-in-toss.yml`)

```yaml
name: Deploy AppsInToss
on:
  workflow_dispatch:
    inputs:
      release_tag: { type: string, required: false, default: "" }
      memo: { type: string, required: false, default: "" }
  workflow_call:
    inputs:
      release_tag: { type: string, required: false, default: "" }
      memo: { type: string, required: false, default: "" }
    secrets:
      APPS_IN_TOSS_API_KEY: { required: true }
permissions:
  contents: read
  packages: read
jobs:
  ait:
    uses: seorilabs/.github/.github/workflows/rn-deploy-ait.yml@main
    secrets:
      APPS_IN_TOSS_API_KEY: ${{ secrets.APPS_IN_TOSS_API_KEY }}
    with:
      release_tag: ${{ inputs.release_tag }}
      memo: ${{ inputs.memo }}
```

배너 광고를 사용하는 WebView 앱은 기존 앱별 `VITE_AD_GROUP_ID`를 named secret으로
전달하고 `require_ad_group_id: true`를 설정한다. 중앙 workflow는 누락·공백 값을
거부하고 식별자를 검증·빌드 step에만 전달한다. 광고가 없는 기존 caller는 이 선택적
입력을 생략한다. 광고 식별자와 공용 배포 API 키를 새로 만들거나 서로 대체하지 않는다.

### GitHub 마켓 오케스트레이터 (`.github/workflows/deploy-all.yml`, repo 로컬)

```yaml
name: Deploy All
on:
  workflow_dispatch:
    inputs:
      release_tag: { type: string, required: false, default: "" }
      deploy_ait: { type: boolean, default: true }
      deploy_google_play: { type: boolean, default: true }
permissions: { contents: read, id-token: write, packages: read }
concurrency:
  group: deploy-all-${{ inputs.release_tag || github.ref }}
  cancel-in-progress: false
jobs:
  ait:
    if: ${{ inputs.deploy_ait }}
    uses: ./.github/workflows/deploy-apps-in-toss.yml
    secrets:
      APPS_IN_TOSS_API_KEY: ${{ secrets.APPS_IN_TOSS_API_KEY }}
    with: { release_tag: ${{ inputs.release_tag }} }
  google-play:
    if: ${{ inputs.deploy_google_play }}
    uses: ./.github/workflows/deploy-google-play.yml
    secrets:
      FIREBASE_ANDROID_GOOGLE_SERVICES_JSON_BASE64: ${{ secrets.FIREBASE_ANDROID_GOOGLE_SERVICES_JSON_BASE64 }}
      GOOGLE_PLAY_UPLOAD_KEYSTORE_BASE64: ${{ secrets.GOOGLE_PLAY_UPLOAD_KEYSTORE_BASE64 }}
      GOOGLE_PLAY_UPLOAD_KEYSTORE_PASSWORD: ${{ secrets.GOOGLE_PLAY_UPLOAD_KEYSTORE_PASSWORD }}
      GOOGLE_PLAY_UPLOAD_KEY_PASSWORD: ${{ secrets.GOOGLE_PLAY_UPLOAD_KEY_PASSWORD }}
    with: { release_tag: ${{ inputs.release_tag }} }
```

> 이 예시는 GitHub에서 실행하는 AIT·Google Play 경로만 묶는다. Apple archive와 업로드는 public hosted macOS/private Xcode Cloud에서 별도 gate로 실행한다. repo 로컬 caller도 각 `workflow_call.secrets` 이름을 선언하고 중앙 workflow에 다시 명시적으로 매핑해야 한다.

## 개발 검수 근거

[개발 워크플로우](../../docs/agent-governance/development-workflow.md)의 승인 설계·테스트 계획·TDD와 등급별 실행 근거를 적용한다. RN·Godot 마켓 경로는 before-build/before-deploy 자산과 승인 커밋의 계획을 새로 읽어 exact SHA·하한·실행 범위·시간을 검증한다. build-only는 before-build, Play 테스트 트랙 승격은 before-deploy, production 승격은 before-release가 필요하다. Godot Pages는 push-to-main 자동 배포를 하지 않으며 명시 dispatch/tag에서 단계별 근거를 확인한다. 태그 없는 dispatch는 draft 보관함을 읽으므로 호출부가 `contents: write`를 주고, 중앙은 그 권한을 근거 확인 job에만 쓴다. 근거 누락은 의도된 차단이다. 예외는 중앙 계약 `scheduledWebDeployException`에 등록된 예약 작업의 병합을 그 저장소가 자체 workflow로 배포하는 경우뿐이다([개발 워크플로우](../../docs/agent-governance/development-workflow.md) 참고).
