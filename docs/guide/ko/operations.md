# 운영과 복구

**한국어** · [English](../en/operations.md) · [简体中文](../zh-CN/operations.md) · [日本語](../ja/operations.md)

[README](../../../README.md) · [설치](installation.md) · [설정](configuration.md)

<a id="로컬-복구와-제한된-용량-추가"></a>

## unknown 복구

`reserved`는 실행 중이거나 중단됐을 수 있는 예약, `unknown`은 결과·사용량이 불확실한 실행입니다. 둘 다 과금됐을 수 있으며 자동 재시도·만료·환불이 없습니다. 기본 한 슬롯을 점유하므로 신규 검토가 막힐 수 있습니다.

1. 같은 백엔드·인증 주체·`REBUT_CONFIG_DIR`에서 `rebut status REQUEST_ID`를 조회합니다. ID를 잃었다면 `rebut status --pending`으로 예약 또는 불명 상태를 최대 100건까지 확인하세요. 지원하는 Worker는 인증 주체 본인의 요청만 표시하며, `has_more`로 목록이 잘렸는지 알 수 있습니다. 이전 Worker에서는 ID로 조회합니다. 두 조회 모두 모델을 호출하지 않습니다. 로컬 조회에는 공급자 키가 필요 없고, Worker 조회는 기존 접속 토큰을 사용합니다.
2. 호스트를 중지하고 닫힌 로컬 SQLite와 설정을 백업합니다. Worker는 Cloudflare D1 내보내기·Time Travel 방식으로 백업합니다.
3. 원래 ID·입력 해시·프로필과 가능한 공급자 요청/사용량 근거를 대조합니다. `not_found`만으로 미실행을 단정하거나 다른 백엔드·새 ID로 재실행하지 마세요.
4. 불확실하면 행·전액 회계 예약·슬롯을 유지합니다. 정산은 독립 근거가 있는 운영자가 해당 `(principal, request_id)`를 확인해 처리하며, 앱은 강제 해제·환불·삭제 도구를 제공하지 않습니다.
5. 예약을 유지하면서 **다른 새 검토**를 의도한 운영자는 로컬 `rebut set max-concurrent N`으로 필요한 용량만 추가할 수 있습니다(최대 10). 기존 예약 해제나 원래 입력 재시도 허가가 아닙니다. 금액 한도는 계속 적용되며 사용자 한도 스냅샷을 유지합니다. 호스트를 재시작하세요.

`budget_reserved_microusd`·`budget_accounted_microusd`는 앱 회계값이며 실제 청구 확인값이 아닙니다. 슬롯 10개가 모두 불확실하면 근거 기반 정산까지 중지합니다. 정산 뒤 임시 용량을 원래 값으로 낮추고 재시작하세요. 요청 행 삭제는 중복 방지를 없애므로 복구 수단으로 사용하지 않습니다.

## 진단

`rebut doctor`는 로컬 설정·키 상태, `doctor --connect`는 선택한 백엔드와 도구 목록을 확인합니다. 모델을 호출하거나 공급자 계정 권한을 확인하지 않습니다. SSH Keychain 접근 실패와 같은 장비의 로그인 세션에서 접근 성공은 구분하세요.

새 unknown 기록의 `unknown_reason`, `provider_elapsed_ms`, 공급자 ID·`upstream_status`는 가능한 경우에만 있습니다. 원문·예외 문자열은 저장하지 않습니다. HTTP 오류를 받은 뒤 본문 대기에서 timeout이 날 수도 있어 필드를 함께 해석하세요. 경과 시간은 실행·청구 완료 증거가 아니며 과거 누락 필드를 복원하지 않습니다.

Gemini 리뷰 결과와 `review_status`에는 `provider_diagnostics`가 나타날 수 있습니다. 헤더 수신, 비어 있지 않은 첫 본문 데이터, 종료까지의 경과 시간을 밀리초로 표시하며, 각 값은 관측한 경우에만 나타납니다. `response`에는 HTTP 상태, 서버·콘텐츠 유형 분류, Cloudflare Ray 헤더의 존재 여부가 있습니다. 이 분류는 응답 경로를 파악하는 단서입니다. 첫 본문 데이터는 오류 페이지에서 올 수도 있습니다.

일반 Gemini 4 Carbon 리뷰는 Google의 스트리밍 API를 사용합니다. 첫 Gemini 이벤트를 받은 시점은 `first_event_elapsed_ms`에 표시됩니다. 스트림이 끝나고 사용량과 리뷰 결과가 검증되면 완료로 처리합니다.

SIGINT/SIGTERM은 진행 중 요청을 unknown으로 기록하고 닫으려 시도합니다. SIGKILL·크래시·연결 단절은 reserved를 남길 수 있습니다. 어떤 경우에도 자동 재실행하지 않습니다.

### Gemini Developer API

- **Gemini가 프로필 목록에 없을 때** `rebut --version`과 연결한 백엔드를 확인하세요. Worker 모드에서는 CLI와 Worker가 모두 0.7.0 이상이어야 합니다. `rebut profile list`로 Gemini 프로필의 등록 및 활성 상태를 확인하세요. [Gemini 설정](configuration.md#gemini-developer-api)
- **`400 FAILED_PRECONDITION`이 발생했을 때** `rebut status REQUEST_ID`에서 `upstream_status`와 `upstream_error_code`를 확인하세요. Google 프로젝트의 결제 상태와 백엔드가 Google에 접속하는 실행 지역을 확인하세요. Worker에 지역 제한이 적용됐다면 지원 지역 인근으로 배치를 조정할 수 있습니다. Rebut 요청 기록에는 공급자 오류 코드가 남습니다. `unknown` 상태에서는 원래 요청 ID를 사용해 조회하세요. [Google 결제 상태](https://aistudio.google.com/docs/billing#verify-billing) · [Gemini 지원 지역](https://aistudio.google.com/docs/available-regions) · [Worker 배치 설정](https://developers.cloudflare.com/workers/configuration/placement/)

### Carbon 백그라운드 리뷰

Worker D1에 `0005_carbon_interactions.sql`을 적용하고 `REBUT_CARBON_BACKGROUND`를 `true`로 설정하면 새 백그라운드 리뷰를 접수합니다. 신규 접수를 끈 뒤에도 기존 요청을 재개하고 수신을 확인할 수 있습니다. 이 모드는 Worker 전용입니다.

1. `rebut collect --profile gemini-carbon --gemini-background gemini-carbon ...`으로 번들을 수집합니다. 프리셋을 쓰는 경우 `--gemini-background PROFILE_ID`에 포함된 Carbon 프로필을 지정합니다. 동결 번들의 입력 해시에 포함되는 `gemini_background: true`는 Google이 해당 리뷰의 입력과 결과를 저장하는 데 동의한다는 뜻입니다. 그룹에서는 지정한 멤버에게만 동의가 적용됩니다. [Google 백그라운드 보존 정책](https://aistudio.google.com/docs/background-execution#data-retention)
2. `review` 또는 `review_many`로 한 번만 제출합니다. 접수된 백그라운드 리뷰는 `reserved`와 `background_state: submitted`로 표시됩니다. `review_status`는 D1 메타데이터를 조회합니다. 제출 여부가 불명확하고 Google ID를 잃었다면 원래 요청 ID로 `review_status`를 확인하고 다시 제출하지 마세요.
3. `review_resume`에 원래 요청 ID와 입력 해시가 포함된 Carbon 단건 동결 번들을 전달합니다. 그룹으로 제출했다면 해당 Carbon 멤버의 공급자가 고정된 번들을 그대로 사용하세요. 같은 ID와 해시의 번들을 개별 수집해 보관할 수 있습니다. 아직 진행 중이거나 조회가 일시적으로 실패하면 같은 번들로 `review_resume`을 다시 호출하세요. 이 호출은 기존 Google 상호작용을 조회합니다. 재개 조회 중 취소 신호가 Worker에 도달하면 Worker는 결과 대기를 중단하고 기존 Google 상호작용을 보존합니다. 레거시 무상태 연결에서는 Worker가 마감 시간까지 조회를 계속하고 결과를 정산할 수 있습니다. 같은 번들로 결과를 조회하세요.
4. 최종 결과를 확인하고 보관한 뒤 Google에 저장된 상호작용을 지우려면 `review_ack`에 `request_id`를 전달합니다. D1에는 요청 메타데이터가 남습니다. Codex에서 `enabled_tools`를 사용한다면 `review_resume`과 `review_ack`를 목록에 추가하세요. 결과를 확인할 수 없는 `unknown` 요청의 Google 저장본을 지우려면 `discard_unverified: true`를 함께 지정하세요.

## 선택형 후속 검증 (`review_verify`)

`review_verify`는 로컬 모드와 업그레이드한 Worker에서 선택한 이전 지적사항을 현재 근거와 대조해요. 명시적으로 선택하는 새 유료 검토이며 일반 `review`는 그대로예요. 기존 Codex MCP 등록에서 `enabled_tools`를 제한한다면 `review_verify`를 추가하고 호스트를 재시작해 사용을 허용하세요. 선택한 프로필의 출력 토큰 한도와 예산 한도는 계속 적용돼요.

`schema_version: 2`이며 공급자를 `openai` 또는 `anthropic`으로 고정한 새 `code` 번들을 준비하세요. Gemini는 지원하지 않아요. 필요하면 `rebut collect --output-schema 1`로 `result_format`을 생략하세요. 출력 스키마 1은 입력 스키마 1이라는 뜻이 아니에요. 승인된 요구사항 원문과 그 UTF-8 SHA-256을 정확히 유지하세요. 현재 `bundle.request_id`는 `prior.request_id`와 달라야 해요. 이전 ID는 여러 검증에서 재사용할 수 있는 호출자 참조이며 인증된 서버 이력이 아니에요.

`{bundle, prior: {request_id, result_sha256, requirements_sha256, findings: [{index, title, explanation}]}, prior_context_sha256}`을 제출하세요. 이전 지적사항은 1–20개를 선택하며, 0부터 시작하는 0–99 범위의 인덱스가 서로 달라야 해요. 제목은 1–1,000자, 설명은 1–4,000자예요. `result_sha256`은 호출자가 저장한 이전 전체 결과를 고정하는 기준값이에요. 출처를 인증하거나 서버 측 결과 매핑을 만들거나 본문 재조회를 허용하지 않아요. 선택한 지적사항에서 비밀정보를 제거한 뒤 해시를 계산하고 제출하세요. 이전 소스와 전체 결과는 로컬에 보관하세요.

값을 검증한 뒤 아래 필드 순서대로 ECMAScript `JSON.stringify`를 사용해 이전 맥락을 정규화하세요. 각 지적사항도 `index`, `title`, `explanation` 순서예요. 제출한 배열 순서를 유지하고 문자열 밖 공백 없는 JSON을 사용하며, 유니코드 정규화 없이 UTF-8로 인코딩하세요. 따옴표와 줄바꿈은 JavaScript의 이스케이프를 따르세요. 해당 바이트의 SHA-256이 `prior_context_sha256`이에요. 다음 Node.js 예시는 현재 번들, 변경하지 않은 승인 요구사항, 선택한 지적사항 배열, 로컬에 저장한 이전 전체 결과를 읽어요. 호출자 참조 `previous-001`은 필요에 맞게 바꾸세요. 출력 객체를 `review_verify`에 제출하세요.

```js
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const bundle = JSON.parse(readFileSync("current.bundle.json", "utf8"));
const requirements = readFileSync("approved-requirements.txt", "utf8");
const selected = JSON.parse(readFileSync("selected-findings.json", "utf8"));
if (bundle.requirements !== requirements)
  throw new Error("Requirements changed");
const prior = {
  request_id: "previous-001",
  result_sha256: sha256(readFileSync("prior-result.json")),
  requirements_sha256: sha256(Buffer.from(requirements, "utf8")),
  findings: selected.map(({ index, title, explanation }) => ({
    index,
    title,
    explanation,
  })),
};
if (bundle.request_id === prior.request_id)
  throw new Error("Use a new request ID");
const input = {
  bundle,
  prior,
  prior_context_sha256: sha256(Buffer.from(JSON.stringify(prior), "utf8")),
};
process.stdout.write(JSON.stringify(input));
```

실시간 응답의 `verification`에는 `summary`, `assessments`, `new_findings`, `additional_evidence`가 들어 있어요. 평가 상태는 `not_present_in_current_evidence`, `still_present`, `insufficient_evidence`예요. 앞의 두 상태에는 현재 근거의 유효한 인용이 필요하며, 인용이 없거나 사용할 수 없으면 `insufficient_evidence`로 바뀌어요. Rebut은 인용한 줄이 제출 범위에 있는지 확인해요. 인용한 내용이 판정을 뒷받침하는지는 설명과 함께 직접 대조하세요. 이 평가는 과거 결함의 수정 사실을 증명하거나 자동 병합 판정을 내리지 않아요. 실시간 결과를 로컬에 저장하세요. 시간 초과나 불확실한 응답 뒤에는 같은 요청 ID와 백엔드로 `review_status`를 조회하세요. 상태 조회는 본문을 다시 제공하거나 다른 유료 호출을 허가하지 않아요.

## 업그레이드·키 교체

0.3.0 업데이트는 [설치 안내](installation.md#codex-등록과-업데이트)의 단계별 순서를 따릅니다. 사용자 지정 디렉터리를 유지하고 등록 전 `config.toml` 전체를 백업하세요. [설치 명령](installation.md#codex-등록과-업데이트)을 따릅니다.

0.2.0 전용 설정을 쓰기 전 `config.json`도 백업하세요. 0.1.0은 새 필드를 거부하므로 Worker 사용자도 롤백 시 이전 설정 복원이 필요할 수 있습니다. 0.1.0으로 돌아가도 로컬 SQLite에 저장된 요청 기록과 예약의 상태는 바뀌지 않습니다. 이전 설정을 복원할 때도 SQLite 파일을 보존하세요.

Worker는 같은 D1을 유지하고 대기 중인 마이그레이션만 적용합니다. bearer 교체는 `AUTH_TOKENS`의 다이제스트와 클라이언트 저장소를 갱신하되 인증 주체 ID는 유지합니다. 공급자 키를 교체할 때는 해당 Worker 시크릿(`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`)을 갱신하세요. 관리자 토큰을 MCP 설정에 넣지 마세요. `rebut remove`는 등록만 제거하며 키, 설정, 요청·사용량 기록은 남습니다.

## 개발 검증

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm run test:package
```

Worker 테스트는 빌드 결과를 사용합니다. 자동 테스트·패키지 smoke는 공급자를 모의 처리하므로 실제 API 동작이나 모델 품질은 검증하지 않습니다. 실제 API 테스트 기본 모델은 `luna-test`, 운영 기본은 `astra-medium`이며 Luna 성공으로 Astra 가용성·품질을 추론하지 않습니다. 과거 검증 상세는 [0.2.0 소스 기록](https://github.com/abruption/rebut/tree/v0.2.0/docs/guide/ko)을 참고하세요.

소스 경계: `service.ts`는 해시·프로필·예약/정산, `review.ts`는 공급자·근거 검증, `local.ts`는 stdio·SQLite, `worker.ts`는 HTTP 인증·D1을 담당합니다. 로컬은 데이터 디렉터리의 SQLite에 기록하고, Worker는 같은 배포에 접속하는 기기가 공유하는 D1에 기록합니다.

## npm 발행

`publish.yml`은 main에서 수동 실행하며 태그·소스·버전을 검증하고 `npm` Environment에서 소유자 승인을 받습니다. 빌드·smoke에는 OIDC 쓰기 권한이 없고 검증한 tarball의 게시 작업만 권한을 갖습니다. PR 병합·GitHub Release 이벤트로 자동 발행하지 않습니다.

원래 실행의 게시 작업과 레지스트리를 먼저 확인하세요. 게시에 실패했거나 결과가 불확실하면 재실행 전에 버전이 이미 공개됐는지 확인하세요. 게시가 성공했다면 레지스트리에서 버전과 파일 해시를 대조하고, 일시적 오류가 난 `Verify npm registry artifact` 작업만 다시 실행하세요. 이미 게시된 버전은 다시 발행하지 마세요. [릴리즈 체크리스트](../../releases/release-checklist.ko.md#github-actions-trusted-publisher)에 설정, 승인, 빌드 산출물의 7일 보존 기간을 정리했습니다. 이 워크플로는 Worker 배포나 설치된 클라이언트의 갱신을 수행하지 않습니다.

## 0.3.0 업그레이드 주의

새 설정 필드나 Anthropic 프로필이 있으면 0.2.x가 설정·프로필 목록을 거부할 수 있습니다. 업데이트 전 실행 중인 Rebut을 종료한 뒤 설정과 SQLite 파일을 백업하세요. 롤백할 때는 0.3.0에서 Anthropic 프로필을 비활성화하고 호환 설정을 복원하는 절차를 검토하세요. 기존 요청 행이나 unknown 예약을 삭제해 해결하지 않습니다. Claude 호스트의 다른 설정은 재직렬화하지 않지만 실행 중인 호스트가 덮어쓸 수 있으므로 종료 후 등록합니다.

일반 `rebut doctor`는 프로필을 해석하거나 SQLite를 만들지 않으며 `profileResolution: not_checked`를 표시합니다. 명시적인 `--connect`·`--provider`만 로컬 프로필 조회와 초기화를 수행할 수 있습니다.
