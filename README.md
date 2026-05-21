# Jira AI 통합 도우미

Jira 기획 문서를 Claude AI로 분석해 **직무별 티켓을 자동 생성**하고, **Release 시 Confluence 요약 페이지를 자동 작성**하는 Chrome 확장 프로그램입니다.

---

## 주요 기능

### 1. 기획 문서 → 직무별 티켓 자동 생성

- **PDF 첨부 분석**: 페이지 단위로 티켓 분리 (`[GROUP] P1 - 기능명` 형식)
- **버전 비교**: 두 버전의 PDF가 있으면 변경된 페이지만 추출
- **Google Sheets 분석**: 시트별 작업 단위로 티켓 생성 (`[GROUP] {시트명} {기능명}` 형식)
- **제목 기반 그룹 자동 분류**: 스토리 제목에서 의미를 파악해 적절한 직무 그룹에만 배정 (예: "관리자 웹" → ADMIN만)
- **Epic 자동 연결/생성**: 기존 Epic이 있으면 연결, 없으면 자동 생성
- **Team-managed / Company-managed 프로젝트 모두 호환**

### 2. Release → Confluence 요약 페이지 자동 작성

- **Release 상세 페이지에서 한 번 클릭**으로 모든 티켓 요약을 Confluence에 게시
- **포함 내용**: Release 메타데이터, 변경 사항 통계(이슈 타입별), 직무 그룹별 티켓 목록(키/제목/상태/담당자)
- **신규 페이지 생성** (히스토리 유지)
- 부모 페이지 지정 가능 (릴리즈 노트 폴더 등)

### 3. AI 프롬프트 커스터마이징

- 옵션 페이지에서 시스템 프롬프트 전체 편집 가능 (`{{변수}}` placeholder 지원)
- 추가 지시사항만 별도로 덧붙이는 것도 가능
- 미리보기로 실제 전송 프롬프트 확인

### 4. 그룹별 "AI 자동 배분 제외" 토글

- 기획·QA처럼 산출물의 주체가 아닌 그룹은 자동 분류에서 제외 가능

---

## 설치 방법

1. 이 폴더를 다운로드
2. `chrome://extensions` 접속
3. 우측 상단 **개발자 모드** ON
4. **"압축해제된 확장 프로그램을 로드합니다"** 클릭
5. `jira-ai-extension` 폴더 선택

---

## 초기 설정

옵션 페이지 열기: `chrome://extensions` → "Jira AI 통합 도우미" 카드의 **세부정보** → **확장 프로그램 옵션**

### 🔑 API 키 설정 탭

#### Claude API Key (필수)

- 발급: [https://console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys)
- 형식: `sk-ant-api03-...`

#### Atlassian (Jira + Confluence) API Token (필수)

Confluence는 Jira와 동일한 인증을 사용합니다.

- **Jira 계정 이메일**: 본인 이메일
- **API Token**: [https://id.atlassian.com/manage-profile/security/api-tokens](https://id.atlassian.com/manage-profile/security/api-tokens) → Create
- **Jira 도메인**: `yourcompany.atlassian.net` (https:// 제외)

#### Confluence 연동 (Release 요약 기능용)

- **Confluence Space Key**: Confluence Space URL의 `/spaces/{KEY}/...` 부분 (대문자)
- **Parent 페이지 ID** _(선택)_: 릴리즈 노트 폴더 페이지 ID. 비우면 Space 루트에 생성
- **Confluence 도메인** _(선택)_: 비우면 Jira와 같은 도메인 사용

#### Google Sheets 연동 (선택 — 3가지 인증 방식 지원)

시트 접근 우선순위: **Service Account → API Key → 사용자 쿠키**

##### 옵션 A: Service Account (권장 — 사설 시트)

1. GCP Console → IAM → 서비스 계정 → 키 → 새 키 만들기 (JSON) → 다운로드
2. Google Sheets API 활성화
3. 옵션 페이지 → **🔐 Service Account** 영역에 JSON 전체 붙여넣기
4. 분석할 Google Sheets를 **서비스 계정 이메일에 뷰어 권한 공유** (필수)

##### 옵션 B: API Key

- [https://console.cloud.google.com](https://console.cloud.google.com) → API 및 서비스 → 사용자 인증 정보 → API Key 발급
- **공개 시트만 접근 가능** ("링크가 있는 모든 사용자 보기"로 설정된 시트)

### 📋 직무 그룹 설정 탭

각 그룹별로 설정:

- **ID** (티켓 프리픽스): `APP`, `WEB`, `ADMIN`, `MW`, ...
- **이름**: 표시용
- **Epic 키**: 비우면 기획 Epic 이름 기준으로 자동 생성
- **제목 키워드**: 매칭 후보 (점수제 — 가장 구체적인 키워드가 이김)
- **AI 자동 배분 제외** 토글: 산출물 주체가 아닌 그룹은 체크 (기획 그룹은 기본 체크됨)
- **색상**: UI 표시용

### 🧠 AI 프롬프트 탭

- **현재 사용 중인 프롬프트 미리보기**: 샘플 제목으로 실제 전송 프롬프트 확인
- **시스템 프롬프트 템플릿**: 전체 편집 가능. `{{변수}}` placeholder 지원
- **추가 지시사항**: 시스템 프롬프트 끝에 자동으로 덧붙음

지원 placeholder:

| 변수              | 치환 값                              |
| ----------------- | ------------------------------------ |
| `{{ISSUE_TITLE}}` | Jira 이슈 제목 (전체)                |
| `{{CORE_TITLE}}`  | `[기획]` 접두사 제거된 제목          |
| `{{GROUP_LIST}}`  | 사용 가능한 그룹 목록 (포맷됨)       |
| `{{ALLOWED_IDS}}` | 그룹 ID 쉼표 구분 (예: `ADMIN, WEB`) |
| `{{MODE_HEADER}}` | "최초 등록 문서" 또는 "버전 비교"    |
| `{{MODE_RULES}}`  | 모드별 규칙 블록                     |
| `{{DESC_HINT}}`   | description 작성 힌트                |

---

## 사용 방법

### 시나리오 1: 기획 PDF로 티켓 생성

| 단계 | 내용                                                    |
| :--: | ------------------------------------------------------- |
|  1   | Jira에서 **[기획]**으로 시작하는 이슈 열기              |
|  2   | 헤더 우측 **「AI 업무 배분」** 버튼 클릭                |
|  3   | AI 분석 진행 (이슈 정보 → 첨부파일 → Claude 분석)       |
|  4   | 결과 패널에서 티켓 미리보기 확인                        |
|  5   | 그룹별 티켓 목록 검토 · 불필요 항목 ✕ 제거              |
|  6   | **「티켓 N개 생성」** 클릭 → 생성 완료 · Jira 링크 표시 |

**버전 비교**: 같은 이슈에 PDF가 2개 이상 첨부되어 있으면 자동으로 최신 vs 이전 버전 비교. 변경된 페이지만 새 티켓으로 생성됨.

### 시나리오 2: Google Sheets로 티켓 생성

1. Jira 이슈 설명·댓글에 Google Sheets URL 포함
2. **「AI 업무 배분」** 버튼 클릭
3. (사설 시트인 경우) 시트가 사전에 Service Account 이메일에 공유되어 있어야 함
4. 시트 데이터를 분석하여 티켓 생성 → 각 티켓은 `[GROUP] {시트명} {기능명}` 형식

### 시나리오 3: Release → Confluence 요약 작성

| 단계 | 내용                                                                               |
| :--: | ---------------------------------------------------------------------------------- |
|  1   | Jira **Release 상세 페이지** 진입 (`/projects/KEY/versions/123` 등)                |
|  2   | **「📝 Confluence 요약 작성」** 클릭 → 티켓 조회 · 그룹화 · Confluence 페이지 생성 |

생성되는 Confluence 페이지 제목: `[PROJECT_KEY] Release {버전명} (날짜)`

---

## 기획서 작성 권장 사항

### PDF

- 페이지 단위로 한 화면/기능을 정의 → 페이지 = 1 티켓 변환 정확도 ↑
- 표지/목차 페이지에 버전 정보 명시
- 이미지 스캔 PDF는 OCR 정확도 의존 — 텍스트 PDF 권장

### Google Sheets

- 각 시트(탭) 단위가 작업 모듈 — 시트명이 티켓 제목 prefix로 들어감
- 행 단위로 명확한 작업 정의

### 이슈 제목

- `[기획]` 접두사 + 핵심 주제 (예: `[기획] 관리자 웹 결제 화면`)
- 직무 그룹 키워드를 자연스럽게 포함 (예: "관리자", "서비스 웹", "MW")

---

## 보안 주의사항

- 모든 API 키는 본인의 `chrome.storage.sync`에만 저장되며 외부 서버로 전송되지 않음
- 단, `chrome.storage.sync`는 본인 Chrome 계정 간 동기화됨 (다른 PC에서도 사용 가능)
- **Service Account 개인키**는 매우 민감한 정보. 본인 Chrome 계정 보안을 유지하세요
- Confluence·Jira API 토큰은 본인 권한 범위 내에서만 동작

---

## 파일 구조

```
jira-ai-extension/
├── manifest.json              # 확장 메타데이터 (v3)
├── icons/                     # 아이콘 (16/48/128px)
├── background/
│   └── service-worker.js      # API 호출 (Jira, Confluence, Claude, Google Sheets)
├── content/
│   ├── content.js             # Jira/Release 페이지 감지·버튼 삽입·결과 UI
│   └── content.css            # 버튼·패널 스타일
├── popup/
│   ├── popup.html             # 확장 아이콘 팝업 (요약/링크)
│   └── popup.js
└── options/
    ├── options.html           # 설정 페이지 (API 키, 그룹, 프롬프트, Confluence)
    └── options.js
```

---

## 변경 이력

### v1.0.0

- 확장 이름 변경: "Jira AI 업무 배분" → "Jira AI 통합 도우미"
- **Release → Confluence 요약 페이지 자동 작성** 기능 추가
- Confluence 연동 설정 추가 (Space Key, Parent 페이지)
- Google Sheets **Service Account** 인증 추가 (사설 시트 지원)
- Google Sheets 시트명을 티켓 제목에 포함 (`[GROUP] {시트명} {기능명}`)
- AI 제목 분류 핸들러 추가 (`CLASSIFY_BY_TITLE` — 키워드 매칭 보완)
- PDF/Google Sheets 분석 → 직무별 티켓 생성
- AI 프롬프트 편집 기능
- 그룹별 AI 자동 배분 제외 토글
- Team-managed 프로젝트 호환

---

## 화면 캡처 (결과)

### 시나리오 1 — 기획 PDF

**1. 기획 이슈**

![기획 이슈](./sample-image/01-jira-issue.png)

**2. AI 업무 배분 버튼**

![AI 업무 배분 버튼](./sample-image/02-ai-button.png)

**3. AI 분석 중**

![AI 분석 중](./sample-image/03-analyzing.png)

**4. 티켓 미리보기**

![티켓 미리보기](./sample-image/04-result-preview.png)

**5. 그룹별 티켓 목록**

![그룹별 티켓 목록](./sample-image/05-ticket-list.png)

**6. 티켓 생성 완료**

![티켓 생성 완료](./sample-image/06-tickets-created.png)

### 시나리오 3 — Release · Confluence

**7. Release 페이지**

![Release 페이지](./sample-image/07-release-page.png)

**8. Confluence 요약**

![Confluence 요약](./sample-image/08-confluence-summary.png)
