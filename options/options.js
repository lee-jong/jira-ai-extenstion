// options/options.js

const COLOR_PRESETS = [
  '#7C3AED','#1D4ED8','#065F46','#92400E','#9D174D',
  '#1E3A8A','#064E3B','#78350F','#831843','#3730A3'
];

// 기획 그룹은 기본값에서 제거 — 기획 스토리는 입력 문서를 제공하는 주체이지
// 산출물 티켓의 대상이 아님. 옵션에서 직접 추가하는 것도 content.js에서 차단됨.
const DEFAULT_GROUPS = [
  {
    id: 'APP',
    name: '앱 개발',
    color: '#1D4ED8',
    epicKey: '',
    titleKeywords: ['서비스', '앱', 'APP'],
    docTypes: ['service'],
    description: '서비스 앱 개발 티켓',
    excludeFromAI: false
  },
  {
    id: 'WEB',
    name: '서비스 웹 개발',
    color: '#065F46',
    epicKey: '',
    titleKeywords: ['서비스', '웹', 'WEB'],
    docTypes: ['service'],
    description: '서비스 웹 개발 티켓',
    excludeFromAI: false
  },
  {
    id: 'ADMIN',
    name: '관리자 개발',
    color: '#92400E',
    epicKey: '',
    titleKeywords: ['관리자', 'ADMIN', '어드민'],
    docTypes: ['admin'],
    description: '관리자(Admin) 개발 티켓',
    excludeFromAI: false
  },
  {
    id: 'MW',
    name: '미들웨어',
    color: '#9D174D',
    epicKey: '',
    titleKeywords: ['미들웨어', 'MW', 'middleware'],
    docTypes: ['sheet'],
    description: '미들웨어 팀 티켓 (Google Sheets 기반)',
    excludeFromAI: false
  }
];

// content/content.js의 DEFAULT_PROMPT_TEMPLATE와 동기화 필요.
const DEFAULT_PROMPT_TEMPLATE = `당신은 기획 문서를 분석하여 개발팀의 직무별 업무를 배분하는 전문가입니다.

## 입력
- 기획 스토리 제목: "{{issueTitle}}"
- 핵심 주제(접두사 제거): "{{coreTitle}}"
- **배분 가능한 직무 그룹 (반드시 이 중에서만 선택)**:
{{groupDesc}}

## 핵심 원칙

### 1. 그룹 선택 (이미 제목·파일명 기반으로 결정됨)
- 사용 가능한 groupId: **{{allowedIds}}**
- 스토리 제목·PDF 파일명의 키워드로 사전 결정되었습니다.
- **동일 키워드가 여러 그룹에 있으면**(예: APP·WEB 모두 "서비스") 시스템이 페이지당 티켓을 각 그룹에 자동 복제합니다.
- Claude는 페이지당 티켓 1개만 반환하면 됩니다 (groupId는 위 목록 중 아무거나 1개).
- 절대 목록 밖의 groupId를 사용하지 마세요.

### 2. 페이지 단위 티켓 생성
- 기획 문서의 **페이지 단위**로 티켓을 생성하세요.
- 한 페이지가 하나의 화면/기능을 다루면 → **그 페이지 = 1개 티켓**.
- 한 페이지에 명확히 분리된 여러 기능이 있을 때만 분할 (남발 금지).
- **summary(티켓 제목)에는 페이지 번호를 넣지 마세요** — 기능명만 (예: "로그인 화면 구현").
- **description(티켓 본문) 첫 줄**에 반드시 "대상 페이지: P{번호}" 형식으로 페이지를 표기하세요.

### 3. {{modeLabel}} (최초 등록 vs 개정 문서 — 기준이 다름, 반드시 준수)
{{modeInstructions}}

## 응답 형식 (JSON만, 다른 텍스트·코드블록 금지)

{
  "summary": "전체 작업/변경 요약 (1-2문장)",
  "tickets": [
    {
      "page": 1,
      "groupId": "그룹 ID (반드시 {{allowedIds}} 중 하나)",
      "summary": "기능명 (40자 이내)",
      "description": "{{descriptionHint}}",
      "priority": "High | Medium | Low"
    }
  ]
}

규칙:
- groupId는 반드시 위 {{allowedIds}} 중 하나 (대소문자 정확)
- page는 정수 (문서의 실제 페이지 번호)
- 각 티켓은 독립적으로 실행 가능해야 함`;

const DOC_TYPE_OPTIONS = [
  { value: 'service', label: '서비스 기획 PDF' },
  { value: 'admin',   label: '관리자 기획 PDF' },
  { value: 'sheet',   label: 'Google Sheets (MW)' },
];

let groups = [];

// 기획 직무 그룹 여부 (저장된 기본값·수동 추가 모두 제거 대상)
function isPlanningGroup(g) {
  if (!g) return true;
  const id = String(g.id || "").trim().toLowerCase();
  const name = String(g.name || "").trim();
  return id === "기획" || id === "plan" || name === "기획";
}

function filterPlanningGroups(list) {
  return (list || []).filter((g) => !isPlanningGroup(g));
}

// ─── 초기화 ───────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  await loadAll();
  renderGroups();
  bindEvents();
  bindPromptEvents();
  renderPromptPreview();
});

function bindPromptEvents() {
  // 편집 가능한 항목들 — 변경 시 미리보기 자동 갱신.
  ['custom-prompt-addition', 'base-prompt-template'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', renderPromptPreview);
  });

  // 기본 템플릿으로 되돌리기 버튼.
  const resetBtn = document.getElementById('reset-prompt-template-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (!confirm('프롬프트 템플릿을 기본값으로 되돌리시겠습니까? (저장 전이라 취소 가능)')) return;
      document.getElementById('base-prompt-template').value = DEFAULT_PROMPT_TEMPLATE;
      renderPromptPreview();
    });
  }

  // 그룹 변경 시에도 미리보기 갱신
  const obs = new MutationObserver(() => renderPromptPreview());
  const c = document.getElementById('groups-container');
  if (c) obs.observe(c, { childList: true, subtree: true, characterData: true });
}

async function loadAll() {
  const data = await chrome.storage.sync.get({
    claudeApiKey: '',
    jiraEmail: '',
    jiraToken: '',
    jiraDomain: '',
    googleApiKey: '',
    googleServiceAccount: null,
    confluenceSpaceKey: '',
    confluenceParentId: '',
    confluenceDomain: '',
    groups: DEFAULT_GROUPS,
    customPromptAddition: '',
    basePromptTemplate: ''
  });

  document.getElementById('claude-key').value = data.claudeApiKey;
  document.getElementById('jira-email').value = data.jiraEmail;
  document.getElementById('jira-token').value = data.jiraToken;
  document.getElementById('jira-domain').value = data.jiraDomain;
  document.getElementById('google-key').value = data.googleApiKey;
  document.getElementById('confluence-space-key').value = data.confluenceSpaceKey || '';
  document.getElementById('confluence-parent-id').value = data.confluenceParentId || '';
  document.getElementById('confluence-domain').value = data.confluenceDomain || '';
  document.getElementById('custom-prompt-addition').value = data.customPromptAddition;

  // Google Service Account JSON 복원 (있으면)
  const saTextarea = document.getElementById('google-sa-json');
  if (saTextarea && data.googleServiceAccount) {
    saTextarea.value = JSON.stringify(data.googleServiceAccount, null, 2);
    validateServiceAccountJson(saTextarea.value);
  }
  // 비어 있으면 기본 템플릿을 보여줘 사용자가 바로 편집을 시작할 수 있게 함.
  document.getElementById('base-prompt-template').value =
    data.basePromptTemplate || DEFAULT_PROMPT_TEMPLATE;

  updateStatusPill('claude-status', data.claudeApiKey);
  updateStatusPill('jira-status', data.jiraToken);
  updateStatusPill('google-status', data.googleApiKey);

  // 마이그레이션: 저장된 그룹에 기획이 남아 있으면 제거 후 저장.
  const stored = data.groups?.length ? data.groups : DEFAULT_GROUPS;
  const migrated = filterPlanningGroups(stored);
  const wasMigrated = migrated.length !== stored.length;
  groups = JSON.parse(JSON.stringify(migrated.length ? migrated : DEFAULT_GROUPS));
  if (wasMigrated) {
    console.log('[Jira AI Options] 기획 그룹 마이그레이션: 제거 완료');
    await chrome.storage.sync.set({ groups });
  }
}

// Service Account JSON 검증 + 피드백 표시. 유효하면 파싱된 객체, 아니면 null.
function validateServiceAccountJson(text) {
  const feedback = document.getElementById('sa-feedback');
  const statusPill = document.getElementById('sa-status');
  const emailInline = document.getElementById('sa-email-inline');

  const setStatus = (cls, label) => {
    if (statusPill) { statusPill.className = `status-pill ${cls}`; statusPill.textContent = label; }
  };

  if (!text || !text.trim()) {
    if (feedback) feedback.innerHTML = '';
    setStatus('none', '미설정');
    if (emailInline) emailInline.textContent = '(JSON 등록 후 표시됨)';
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    if (feedback) feedback.innerHTML = `<span style="color:#991B1B;">❌ JSON 파싱 실패: ${e.message}</span>`;
    setStatus('err', '오류');
    return null;
  }

  const missing = [];
  if (parsed.type !== 'service_account') missing.push('"type": "service_account"');
  if (!parsed.client_email) missing.push('client_email');
  if (!parsed.private_key) missing.push('private_key');
  if (!/-----BEGIN PRIVATE KEY-----/.test(parsed.private_key || '')) missing.push('private_key 형식 (PKCS#8 PEM)');

  if (missing.length > 0) {
    if (feedback) feedback.innerHTML = `<span style="color:#991B1B;">❌ 필수 필드 누락 또는 형식 오류: ${missing.join(', ')}</span>`;
    setStatus('err', '오류');
    return null;
  }

  if (feedback) {
    feedback.innerHTML = `
      <div style="color:#065F46;">✓ 유효한 서비스 계정 JSON</div>
      <div style="color:#475569;margin-top:4px;font-size:11px;">
        <strong>이메일:</strong> <code style="background:#F1F5F9;padding:1px 6px;border-radius:3px;font-size:11px;">${parsed.client_email}</code>
        ·
        <strong>프로젝트:</strong> ${parsed.project_id || '(없음)'}
      </div>`;
  }
  setStatus('ok', '설정됨');
  if (emailInline) emailInline.textContent = parsed.client_email;
  return parsed;
}

function updateStatusPill(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  if (value) {
    el.className = 'status-pill ok';
    el.textContent = '설정됨';
  } else {
    el.className = 'status-pill none';
    el.textContent = '미설정';
  }
}

// ─── 그룹 렌더링 ──────────────────────────────────────────
function renderGroups() {
  const container = document.getElementById('groups-container');
  container.innerHTML = '';
  groups.forEach((g, idx) => container.appendChild(makeGroupCard(g, idx)));
}

function makeGroupCard(g, idx) {
  const wrap = document.createElement('div');
  wrap.className = 'group-card';
  wrap.dataset.idx = idx;

  const docTypeTagsHtml = DOC_TYPE_OPTIONS.map(opt => {
    const sel = (g.docTypes || []).includes(opt.value) ? 'selected' : '';
    return `<span class="doc-type-tag ${sel}" data-value="${opt.value}" data-idx="${idx}">${opt.label}</span>`;
  }).join('');

  const colorDots = COLOR_PRESETS.map(c => {
    const sel = g.color === c ? 'selected' : '';
    return `<div class="color-preset ${sel}" style="background:${c};" data-color="${c}" data-idx="${idx}" title="${c}"></div>`;
  }).join('');

  const excludeBadge = g.excludeFromAI
    ? '<span style="font-size:10px;padding:2px 8px;background:#FEF3C7;color:#92400E;border-radius:4px;margin-left:4px;">AI 제외</span>'
    : '';

  wrap.innerHTML = `
    <div class="group-card-header" data-toggle="${idx}">
      <span class="group-badge" style="background:${g.color}20;color:${g.color};border:1px solid ${g.color}40;">${g.id}</span>
      <span class="group-name">${g.name}${excludeBadge}</span>
      <span class="group-epic-preview" id="epic-preview-${idx}">${g.epicKey ? 'Epic: ' + g.epicKey : 'Epic 미설정'}</span>
      <button class="btn-remove-group" data-remove="${idx}" title="삭제">✕</button>
      <span class="group-toggle" id="toggle-icon-${idx}">▼</span>
    </div>
    <div class="group-card-body" id="group-body-${idx}">
      <div class="field-row">
        <span class="field-label">ID (프리픽스)</span>
        <div style="flex:1;">
          <input type="text" class="grp-id" data-idx="${idx}" value="${g.id}" placeholder="예: APP, WEB, MW" style="text-transform:uppercase;" />
          <div class="field-hint">티켓 제목 앞에 [${g.id}] 형식으로 붙습니다</div>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">직무 이름</span>
        <input type="text" class="grp-name" data-idx="${idx}" value="${g.name}" placeholder="예: 서비스 웹 개발" />
      </div>
      <div class="field-row">
        <span class="field-label">Epic 키</span>
        <div style="flex:1;">
          <input type="text" class="grp-epic" data-idx="${idx}" value="${g.epicKey}" placeholder="예: ET-2 (비워두면 자동 생성)" />
          <div class="field-hint">비워두면 기획 Epic 이름 기준으로 자동 생성합니다 (예: [기획] Proto Type Epic → [WEB] Proto Type Epic)</div>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">제목 키워드</span>
        <div style="flex:1;">
          <input type="text" class="grp-keywords" data-idx="${idx}" value="${(g.titleKeywords||[]).join(', ')}" placeholder="예: 서비스, 웹, WEB" />
          <div class="field-hint">기획 스토리 제목에 이 키워드가 포함되면 이 그룹에 티켓이 생성됩니다. 쉼표로 구분.</div>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">문서 타입</span>
        <div style="flex:1;">
          <div class="doc-type-tags">${docTypeTagsHtml}</div>
          <div class="field-hint">이 그룹이 처리할 문서 타입을 선택하세요</div>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">색상</span>
        <div class="color-presets">${colorDots}</div>
      </div>
      <div class="field-row" style="background:#FFFBEB;border:1px solid #FCD34D;border-radius:6px;padding:10px 12px;align-items:center;">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;color:#92400E;flex:1;">
          <input type="checkbox" class="grp-exclude" data-idx="${idx}" ${g.excludeFromAI ? 'checked' : ''} style="width:14px;height:14px;cursor:pointer;" />
          <strong>AI 자동 배분에서 제외</strong>
          <span style="color:#78350F;font-weight:400;">— 체크 시 이 그룹은 AI 분석 결과에 포함되지 않습니다 (예: 기획 그룹은 산출물의 주체가 아니라 입력 문서를 만드는 주체이므로 제외 권장)</span>
        </label>
      </div>
    </div>
  `;
  return wrap;
}

// ─── 이벤트 바인딩 ────────────────────────────────────────
function bindEvents() {
  // 탭 전환
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
    });
  });

  // 비밀번호 토글
  document.querySelectorAll('.btn-toggle-vis').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      input.type = input.type === 'password' ? 'text' : 'password';
    });
  });

  // 그룹 컨테이너 이벤트 위임
  const container = document.getElementById('groups-container');
  container.addEventListener('click', e => {
    // 헤더 토글
    const toggle = e.target.closest('[data-toggle]');
    if (toggle && !e.target.closest('[data-remove]')) {
      const idx = toggle.dataset.toggle;
      const body = document.getElementById('group-body-' + idx);
      const icon = document.getElementById('toggle-icon-' + idx);
      body.classList.toggle('open');
      icon.classList.toggle('open');
      return;
    }
    // 삭제
    const removeBtn = e.target.closest('[data-remove]');
    if (removeBtn) {
      const idx = parseInt(removeBtn.dataset.remove);
      if (confirm(`"${groups[idx].name}" 그룹을 삭제하시겠습니까?`)) {
        groups.splice(idx, 1);
        renderGroups();
      }
      return;
    }
    // 문서 타입 태그 토글
    const tag = e.target.closest('.doc-type-tag');
    if (tag) {
      const idx = parseInt(tag.dataset.idx);
      const val = tag.dataset.value;
      const arr = groups[idx].docTypes || [];
      if (arr.includes(val)) {
        groups[idx].docTypes = arr.filter(v => v !== val);
      } else {
        groups[idx].docTypes = [...arr, val];
      }
      tag.classList.toggle('selected');
      return;
    }
    // 색상 프리셋
    const colorDot = e.target.closest('.color-preset');
    if (colorDot) {
      const idx = parseInt(colorDot.dataset.idx);
      groups[idx].color = colorDot.dataset.color;
      // 뱃지 색상 즉시 반영
      const badge = container.querySelector(`.group-card[data-idx="${idx}"] .group-badge`);
      if (badge) {
        badge.style.background = groups[idx].color + '20';
        badge.style.color = groups[idx].color;
        badge.style.borderColor = groups[idx].color + '40';
      }
      colorDot.closest('.color-presets').querySelectorAll('.color-preset').forEach(d => d.classList.remove('selected'));
      colorDot.classList.add('selected');
    }
  });

  // 인풋 변경 반영
  container.addEventListener('input', e => {
    const el = e.target;
    const idx = parseInt(el.dataset.idx);
    if (isNaN(idx)) return;

    if (el.classList.contains('grp-id')) {
      groups[idx].id = el.value.toUpperCase();
      const badge = container.querySelector(`.group-card[data-idx="${idx}"] .group-badge`);
      if (badge) badge.textContent = groups[idx].id;
    }
    if (el.classList.contains('grp-name')) {
      groups[idx].name = el.value;
      const nameEl = container.querySelector(`.group-card[data-idx="${idx}"] .group-name`);
      if (nameEl) nameEl.textContent = groups[idx].name;
    }
    if (el.classList.contains('grp-epic')) {
      groups[idx].epicKey = el.value.trim().toUpperCase();
      const preview = document.getElementById('epic-preview-' + idx);
      if (preview) preview.textContent = groups[idx].epicKey ? 'Epic: ' + groups[idx].epicKey : 'Epic 미설정';
    }
    if (el.classList.contains('grp-keywords')) {
      groups[idx].titleKeywords = el.value.split(',').map(k => k.trim()).filter(Boolean);
    }
  });

  // 체크박스 변경 (input 이벤트로는 일부 브라우저에서 안 잡혀서 change 별도)
  container.addEventListener('change', e => {
    const el = e.target;
    const idx = parseInt(el.dataset.idx);
    if (isNaN(idx)) return;
    if (el.classList.contains('grp-exclude')) {
      groups[idx].excludeFromAI = el.checked;
      renderGroups();  // AI 제외 뱃지 표시 갱신
      renderPromptPreview();  // 미리보기 갱신 (제외된 그룹은 프롬프트에서 빠짐)
      // 카드 열림 상태 복원
      setTimeout(() => {
        const body = document.getElementById('group-body-' + idx);
        const icon = document.getElementById('toggle-icon-' + idx);
        if (body) { body.classList.add('open'); icon?.classList.add('open'); }
      }, 0);
    }
  });

  // 그룹 추가
  document.getElementById('add-group-btn').addEventListener('click', () => {
    groups.push({
      id: 'NEW',
      name: '새 직무 그룹',
      color: '#6B7280',
      epicKey: '',
      titleKeywords: [],
      docTypes: [],
      description: ''
    });
    renderGroups();
    // 마지막 카드 자동 펼치기
    const lastIdx = groups.length - 1;
    setTimeout(() => {
      const body = document.getElementById('group-body-' + lastIdx);
      const icon = document.getElementById('toggle-icon-' + lastIdx);
      if (body) { body.classList.add('open'); icon.classList.add('open'); }
    }, 50);
  });

  // API 키 실시간 상태 업데이트
  document.getElementById('claude-key').addEventListener('input', e => updateStatusPill('claude-status', e.target.value));
  document.getElementById('jira-token').addEventListener('input', e => updateStatusPill('jira-status', e.target.value));
  document.getElementById('google-key').addEventListener('input', e => updateStatusPill('google-status', e.target.value));

  // Service Account JSON 실시간 검증
  const saTextarea = document.getElementById('google-sa-json');
  if (saTextarea) {
    saTextarea.addEventListener('input', (e) => validateServiceAccountJson(e.target.value));
  }

  // 저장
  document.getElementById('save-btn').addEventListener('click', saveAll);
  document.getElementById('save-btn-top').addEventListener('click', saveAll);

  // 초기화
  document.getElementById('reset-btn').addEventListener('click', () => {
    if (confirm('직무 그룹을 기본값으로 초기화하시겠습니까?')) {
      groups = JSON.parse(JSON.stringify(DEFAULT_GROUPS));
      renderGroups();
    }
  });
}

// ─── 저장 ─────────────────────────────────────────────────
async function saveAll() {
  // 저장 시점에도 한 번 더 기획 그룹을 거른다 (사용자가 수동 추가했어도 안전망).
  const cleanGroups = filterPlanningGroups(groups);

  const templateInput = document.getElementById('base-prompt-template').value;
  // 기본 템플릿과 동일하면 빈 문자열로 저장 (이후 기본값 변경이 자동 반영되도록).
  const basePromptTemplate =
    templateInput.trim() === DEFAULT_PROMPT_TEMPLATE.trim() ? '' : templateInput;

  // Service Account JSON 파싱 (유효하지 않으면 null 저장)
  const saText = document.getElementById('google-sa-json')?.value || '';
  const googleServiceAccount = saText.trim() ? validateServiceAccountJson(saText) : null;

  await chrome.storage.sync.set({
    claudeApiKey: document.getElementById('claude-key').value.trim(),
    jiraEmail: document.getElementById('jira-email').value.trim(),
    jiraToken: document.getElementById('jira-token').value.trim(),
    jiraDomain: document.getElementById('jira-domain').value.trim().replace(/^https?:\/\//, ''),
    googleApiKey: document.getElementById('google-key').value.trim(),
    googleServiceAccount,
    confluenceSpaceKey: document.getElementById('confluence-space-key').value.trim().toUpperCase(),
    confluenceParentId: document.getElementById('confluence-parent-id').value.trim(),
    confluenceDomain: document.getElementById('confluence-domain').value.trim().replace(/^https?:\/\//, '').replace(/\/$/, ''),
    groups: cleanGroups,
    customPromptAddition: document.getElementById('custom-prompt-addition').value,
    basePromptTemplate
  });

  // 서비스 계정이 변경되면 캐시된 access token 무효화 (다른 계정의 토큰을 쓰지 않도록)
  try {
    await chrome.storage.local.remove('googleAccessToken');
  } catch (e) { /* 무시 */ }
  groups = cleanGroups;

  ['saved-msg', 'saved-msg-top'].forEach(id => {
    const el = document.getElementById(id);
    el.style.display = 'inline';
    setTimeout(() => { el.style.display = 'none'; }, 2500);
  });
}

// ─── 프롬프트 미리보기 ───────────────────────────────────
// content.js의 buildSystemPrompt와 같은 템플릿 치환 로직.
// 런타임에는 실제 스토리 티켓 제목/그룹이 들어가지만, 미리보기에서는
// 현재 등록된 그룹과 더미 제목으로 치환 결과를 보여준다.
function applyPromptTemplate(template, vars) {
  return template.replace(/\{\{(\w+)\}\}/g, (m, key) =>
    key in vars ? vars[key] : m
  );
}

function buildPromptVars(sampleTitle, allGroups, isFirst) {
  const groupDesc = allGroups.map(g => {
    const kws = (g.titleKeywords || []).join(', ');
    const desc = g.description ? ` — ${g.description}` : '';
    const kwLine = kws ? ` (키워드: ${kws})` : '';
    return `- [${g.id}] ${g.name}${kwLine}${desc}`;
  }).join('\n');

  return {
    issueTitle: sampleTitle,
    coreTitle: sampleTitle.replace(/^\[기획\]\s*/, '').trim(),
    groupDesc,
    allowedIds: allGroups.map(g => g.id).join(', '),
    modeLabel: isFirst ? '최초 등록 문서' : '개정 문서 (버전·마킹 기준)',
    modeInstructions: isFirst
      ? '- 최초 등록: 현재 PDF 전체 기준, 개발 필요한 모든 페이지에 티켓\n- 마킹/이전 버전 비교 규칙 미적용'
      : '- 개정: 현재 문서 버전과 동일한 마킹이 있는 페이지만 티켓\n- description에 마킹된 변경 내용 상세 기술\n- 마킹 버전 불일치·버전만 상향 → tickets []',
    descriptionHint: isFirst
      ? '첫 줄 "대상 페이지: P{n}" 후 개발 작업 3-5줄'
      : '첫 줄 "대상 페이지: P{n}" 후 마킹된 변경 내용 상세 3-5줄'
  };
}

function renderPromptPreview() {
  const previewEl = document.getElementById('prompt-preview');
  if (!previewEl) return;

  // 사용자가 편집 중인 템플릿(없으면 기본값)을 그대로 미리보기에 사용.
  const editing = document.getElementById('base-prompt-template').value;
  const template = editing.trim() ? editing : DEFAULT_PROMPT_TEMPLATE;
  const customAddition = document.getElementById('custom-prompt-addition').value;

  // 미리보기 전용 더미 제목 — 실제 런타임에서는 스토리 티켓 제목이 사용됨.
  const sampleTitle = '[기획] 샘플 스토리 제목';
  const vars = buildPromptVars(sampleTitle, groups, true);

  let prompt = applyPromptTemplate(template, vars);
  if (customAddition && customAddition.trim()) {
    prompt += `\n\n## 추가 지시사항 (사용자 정의)\n${customAddition.trim()}`;
  }

  const header =
    `// 실제 호출 시 {{변수}}는 자동 치환됩니다.\n` +
    `// 지원 변수: issueTitle, coreTitle, groupDesc, allowedIds, modeLabel, modeInstructions, descriptionHint\n` +
    `// (현재 등록된 직무 그룹 ${groups.length}개 기준으로 미리보기 생성)\n\n`;

  previewEl.textContent = header + prompt;
}
