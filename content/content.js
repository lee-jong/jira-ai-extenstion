// content/content.js
(function () {
  "use strict";

  // ─── 상태 ─────────────────────────────────────────────
  let lastUrl = "";
  let settings = null;
  let watcherTimer = null;
  // 동시 실행 가드: 한 번 수행 후 재실행 시 이전 진행 상태가 남아 패널/SW 호출이
  // 중복으로 흘러가는 문제를 막기 위함. finally에서 반드시 false로 리셋.
  let isRunning = false;
  // ESC 핸들러 leak 방지 — showPanel마다 새로 추가하지 않고 단일 핸들러 재사용.
  let escHandler = null;

  // ─── 시작 ─────────────────────────────────────────────
  async function init() {
    settings = await loadSettings();
    if (!settings.claudeApiKey) return;
    startUrlWatcher();
  }

  // ─── URL 변경 감지 (폴링 방식 — MutationObserver 대신) ──
  // MutationObserver는 Jira 리렌더링 시 너무 자주 트리거되어 버튼이 사라짐
  function startUrlWatcher() {
    if (watcherTimer) clearInterval(watcherTimer);
    watcherTimer = setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        onUrlChange();
      }
    }, 500);
    // 최초 실행
    lastUrl = location.href;
    onUrlChange();
  }

  function onUrlChange() {
    // 모든 확장 버튼 정리
    document.getElementById("jira-ai-btn")?.remove();
    document.getElementById("jira-ai-release-btn-wrapper")?.remove();
    document.getElementById("jira-ai-release-btn")?.remove();

    // Release 상세 페이지
    if (isReleasePage()) {
      mountReleaseButton();
      return;
    }

    if (!isTargetPage()) return;

    // 기획 이슈 페이지 → AI 업무 배분 버튼
    waitForTitle().then((title) => {
      if (!title) return;
      if (!title.startsWith("[기획]")) return;
      waitForTarget().then((target) => {
        if (!target) return;
        mountButton(target);
      });
    });
  }

  // ─── 대상 페이지 확인 ─────────────────────────────────
  function isTargetPage() {
    const href = location.href;
    return (
      /\/browse\/[A-Z]+-\d+/.test(href) ||
      /[?&]selectedIssue=[A-Z]+-\d+/.test(href)
    );
  }

  // Jira Release 상세 페이지 URL 패턴들:
  //   /projects/{KEY}/versions/{ID}
  //   /jira/software/projects/{KEY}/releases/{ID}
  //   /jira/software/c/projects/{KEY}/releases/{ID}
  function isReleasePage() {
    const href = location.href;
    return (
      /\/projects\/[A-Z]+\/versions\/\d+/.test(href) ||
      /\/jira\/software\/(c\/)?projects\/[A-Z]+\/releases\/\d+/.test(href)
    );
  }

  function extractReleaseInfo() {
    const href = location.href;
    let m = href.match(/\/projects\/([A-Z]+)\/versions\/(\d+)/)
         || href.match(/\/jira\/software\/(?:c\/)?projects\/([A-Z]+)\/releases\/(\d+)/);
    return m ? { projectKey: m[1], versionId: m[2] } : null;
  }

  // ─── 제목 로딩 대기 ───────────────────────────────────
  function waitForTitle(maxWait = 8000) {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        const title = getIssueTitle();
        if (title) return resolve(title);
        if (Date.now() - start > maxWait) return resolve(null);
        setTimeout(check, 300);
      };
      check();
    });
  }

  // ─── 버튼 삽입 위치 로딩 대기 ────────────────────────
  function waitForTarget(maxWait = 8000) {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        const t = findInsertTarget();
        if (t) return resolve(t);
        if (Date.now() - start > maxWait) return resolve(null);
        setTimeout(check, 300);
      };
      check();
    });
  }

  // ─── 이슈 제목 추출 ───────────────────────────────────
  function getIssueTitle() {
    // 1. data-testid 기반 (Next-gen Jira Cloud)
    const byTestId = document.querySelector(
      '[data-testid="issue.views.issue-base.foundation.summary.heading"]',
    );
    if (byTestId?.textContent.trim()) return byTestId.textContent.trim();

    // 2. 페이지 내 모든 h1 중 [기획] 시작하는 것
    for (const h1 of document.querySelectorAll("h1")) {
      const t = h1.textContent.trim();
      if (t.startsWith("[기획]")) return t;
    }

    // 3. 브라우저 탭 타이틀
    const m = document.title.match(/(\[기획][^\-–|]+)/);
    if (m) return m[1].trim();

    return null;
  }

  // ─── 버튼 삽입 위치 탐색 ─────────────────────────────
  function findInsertTarget() {
    // 전체 페이지 / 사이드 패널 공통 셀렉터 우선순위 순
    const selectors = [
      // Next-gen 전체 페이지 — 상태 버튼 영역
      '[data-testid="issue.views.issue-base.foundation.status.status-field-wrapper"]',
      // Next-gen 사이드 패널 — 상태/액션 래퍼
      '[data-testid="issue.views.issue-base.context.status-and-actions-wrapper"]',
      // 공통 액션 영역
      '[data-testid="issue-header-actions"]',
      '[data-testid="issue.views.issue-base.context.breadcrumbs.container"]',
      // 클래스 기반 (버전마다 다를 수 있음)
      '[class*="PrimaryActions"]',
      '[class*="ActionSection"]',
      '[class*="HeaderActions"]',
      // 구형 Jira
      ".opsbar-operations",
      ".issue-header-content",
    ];

    for (const s of selectors) {
      const el = document.querySelector(s);
      if (el) return el;
    }

    // 최후 수단: [기획] 제목 h1 자체
    for (const h1 of document.querySelectorAll("h1")) {
      if (h1.textContent.trim().startsWith("[기획]")) return h1;
    }

    return null;
  }

  // ─── 버튼 마운트 + 유지 ───────────────────────────────
  // Jira가 리렌더링해서 버튼을 지우면 다시 삽입
  function mountButton(initialTarget) {
    insertBtn(initialTarget);

    // 버튼이 사라지면 재삽입하는 감시자
    const guardian = new MutationObserver(() => {
      if (document.getElementById("jira-ai-btn")) return; // 아직 있으면 패스
      if (!isTargetPage()) return; // 페이지 떠났으면 패스
      const title = getIssueTitle();
      if (!title?.startsWith("[기획]")) return;
      const target = findInsertTarget();
      if (target) insertBtn(target);
    });

    guardian.observe(document.body, { childList: true, subtree: true });

    // URL 바뀌면 감시자 해제
    const urlCheck = setInterval(() => {
      if (!document.getElementById("jira-ai-btn") && !isTargetPage()) {
        guardian.disconnect();
        clearInterval(urlCheck);
      }
    }, 1000);
  }

  function insertBtn(target) {
    if (document.getElementById("jira-ai-btn")) return;
    const btn = document.createElement("button");
    btn.id = "jira-ai-btn";
    btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>AI 업무 배분`;
    btn.addEventListener("click", () => onButtonClick(settings));
    target.insertAdjacentElement("afterend", btn);
  }

  // ─── Release 페이지 버튼 ─────────────────────────────────
  // 우측 사이드바 최상단에 표시 (사이드바 못 찾으면 우상단 floating 폴백)
  function mountReleaseButton() {
    const waitMax = 8000;
    const start = Date.now();
    const tryInsert = () => {
      if (document.getElementById("jira-ai-release-btn")) return;

      // 1차: 우측 사이드바(릴리즈 상세 정보 패널) 최상단에 삽입
      const sidebar =
        document.querySelector('[data-testid="releases-version-detail-issue-panel.ui.heading-wrapper"]')?.parentElement ||
        document.querySelector('[data-testid*="releases-version-detail"][data-testid*="sidebar"]') ||
        document.querySelector('[data-testid*="version-detail-sidebar"]') ||
        document.querySelector('[data-testid*="releases-version-detail.ui.details"]') ||
        document.querySelector('aside[aria-label*="release" i]') ||
        document.querySelector('aside[aria-label*="version" i]') ||
        document.querySelector('[data-testid*="sidebar"] [data-testid*="details"]');

      if (sidebar) {
        const wrapper = createReleaseButton(true);
        sidebar.insertBefore(wrapper, sidebar.firstChild);
        return;
      }

      // 2차: 페이지 우상단 floating (Jira 헤더 아래 고정 위치) — 안정적인 폴백
      // 어떤 사이드바 구조여도 동작하며, "우측 맨 위" 요구사항 충족
      if (Date.now() - start > 2500) {  // 2.5초 사이드바 못 찾으면 floating으로
        const wrapper = createReleaseButton(false);
        wrapper.style.cssText += `
          position: fixed;
          top: 70px;
          right: 24px;
          z-index: 9000;
          box-shadow: 0 4px 12px rgba(0,0,0,0.15);
        `;
        document.body.appendChild(wrapper);
        return;
      }
      setTimeout(tryInsert, 300);
    };
    tryInsert();
  }

  function createReleaseButton(inSidebar) {
    const wrapper = document.createElement("div");
    wrapper.id = "jira-ai-release-btn-wrapper";
    wrapper.style.cssText = inSidebar
      ? "padding:12px 16px;border-bottom:1px solid #E5E7EB;"
      : "";
    const btn = document.createElement("button");
    btn.id = "jira-ai-release-btn";
    btn.style.cssText = `
      display:inline-flex;align-items:center;justify-content:center;gap:6px;
      background:#0052CC;color:#fff;border:none;border-radius:6px;
      padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer;
      width:${inSidebar ? '100%' : 'auto'};
      font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
      transition: background 0.15s;
    `;
    btn.innerHTML = `📝 Confluence 요약 작성`;
    btn.addEventListener("mouseenter", () => btn.style.background = '#0747A6');
    btn.addEventListener("mouseleave", () => btn.style.background = '#0052CC');
    btn.addEventListener("click", onReleaseButtonClick);
    wrapper.appendChild(btn);
    return wrapper;
  }

  // 진행 중인 Confluence 게시 컨텍스트 (미리보기 → 게시 단계에서 공유)
  let _confluencePostContext = null;

  async function onReleaseButtonClick() {
    const info = extractReleaseInfo();
    if (!info) {
      showPanel("error", { message: "Release ID를 URL에서 추출하지 못했습니다." });
      return;
    }
    const settingsFresh = await loadSettings();
    if (!settingsFresh.confluenceSpaceKey) {
      showPanel("error", {
        message: "Confluence Space Key가 설정되지 않았습니다. 옵션 페이지 → Confluence 연동에서 Space Key를 입력해주세요."
      });
      return;
    }
    if (!settingsFresh.jiraEmail || !settingsFresh.jiraToken) {
      showPanel("error", {
        message: "Jira 이메일/API 토큰이 필요합니다 (Confluence는 동일 인증 사용). 옵션 페이지에서 설정해주세요."
      });
      return;
    }

    showPanel("loading", { step: 1, message: "Release 정보 조회 중..." });

    try {
      const jiraDomain = settingsFresh.jiraDomain || location.hostname;
      const auth = {
        jiraDomain,
        jiraEmail: settingsFresh.jiraEmail,
        jiraToken: settingsFresh.jiraToken,
      };

      const releaseRes = await msg("GET_JIRA_RELEASE", { ...auth, versionId: info.versionId });
      if (!releaseRes.success) throw new Error("Release 조회 실패: " + releaseRes.error);
      const release = releaseRes.version;

      updatePanel("loading", { step: 2, message: `티켓 조회 중 (Release: ${release.name})...` });

      const issuesRes = await msg("GET_JIRA_RELEASE_ISSUES", { ...auth, versionId: info.versionId });
      if (!issuesRes.success) throw new Error("Release 이슈 조회 실패: " + issuesRes.error);
      const issues = issuesRes.issues;

      if (issues.length === 0) {
        showPanel("error", {
          message: `Release "${release.name}"에 속한 티켓이 없습니다.`
        });
        return;
      }

      const grouped = groupTicketsByPrefix(issues);
      const typeStats = countByType(issues);
      const pageTitle = buildReleasePageTitle(release, info.projectKey);
      const storageHtml = buildReleaseConfluenceHtml(release, info.projectKey, jiraDomain, grouped, typeStats);

      // 동일 제목 페이지 존재 확인 (미리보기에서 "생성/업데이트" 라벨 결정용)
      updatePanel("loading", { step: 3, message: "동일 제목 페이지 확인 중..." });
      const checkRes = await msg("CHECK_CONFLUENCE_PAGE", {
        jiraDomain,
        confluenceDomain: settingsFresh.confluenceDomain || '',
        confluenceSpaceKey: settingsFresh.confluenceSpaceKey,
        title: pageTitle,
        jiraEmail: settingsFresh.jiraEmail,
        jiraToken: settingsFresh.jiraToken,
      });
      const existingPage = checkRes?.success && checkRes.exists ? checkRes : null;

      // 게시 컨텍스트 저장 → "게시" 버튼 클릭 시 사용
      _confluencePostContext = {
        confluenceArgs: {
          jiraDomain,
          confluenceDomain: settingsFresh.confluenceDomain || '',
          confluenceSpaceKey: settingsFresh.confluenceSpaceKey,
          confluenceParentId: settingsFresh.confluenceParentId || '',
          title: pageTitle,
          storageHtml,
          jiraEmail: settingsFresh.jiraEmail,
          jiraToken: settingsFresh.jiraToken,
        },
        pageTitle,
        releaseName: release.name,
        ticketCount: issues.length,
        existingPage,
      };

      showPanel("preview", _confluencePostContext);
    } catch (e) {
      showPanel("error", { message: e.message });
    }
  }

  // 미리보기에서 "게시" 클릭 시 실제 Confluence POST/PUT 호출
  async function postConfluencePageFromPreview() {
    const ctx = _confluencePostContext;
    if (!ctx) return;
    showPanel("loading", { step: 1, message: ctx.existingPage ? "기존 페이지 업데이트 중..." : "신규 페이지 생성 중..." });
    try {
      const createRes = await msg("CREATE_CONFLUENCE_PAGE", ctx.confluenceArgs);
      if (!createRes.success) throw new Error(createRes.error);

      showPanel("success", {
        title: createRes.title,
        pageUrl: createRes.pageUrl,
        isUpdate: createRes.isUpdate,
        oldVersion: createRes.oldVersion,
        newVersion: createRes.newVersion,
      });
    } catch (e) {
      showPanel("error", { message: e.message });
    } finally {
      _confluencePostContext = null;
    }
  }

  // 티켓 summary에서 [GROUP] 프리픽스 추출하여 그룹화
  function groupTicketsByPrefix(issues) {
    const grouped = {};
    for (const issue of issues) {
      const summary = issue.fields.summary || '';
      const m = summary.match(/^\[([^\]]+)\]\s*/);
      const groupId = m ? m[1] : '(미분류)';
      (grouped[groupId] = grouped[groupId] || []).push(issue);
    }
    return grouped;
  }

  function countByType(issues) {
    const counts = {};
    for (const issue of issues) {
      const type = issue.fields.issuetype?.name || '(타입 없음)';
      counts[type] = (counts[type] || 0) + 1;
    }
    return counts;
  }

  function buildReleasePageTitle(release, projectKey) {
    const date = release.releaseDate || release.startDate || new Date().toISOString().slice(0, 10);
    return `[${projectKey}] Release ${release.name} (${date})`;
  }

  // Confluence storage format (XHTML) 생성.
  // 사용자 요청: 직무 그룹별 티켓 목록 + 변경 사항 통계
  function buildReleaseConfluenceHtml(release, projectKey, jiraDomain, grouped, typeStats) {
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c =>
      ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])
    );

    const releasedDate = release.releaseDate || '(미설정)';
    const statusText = release.released ? '✅ 릴리즈 완료' : (release.archived ? '📦 보관됨' : '🚧 진행 중');
    const totalCount = Object.values(grouped).reduce((sum, arr) => sum + arr.length, 0);

    // 헤더
    let html = `<h1>Release ${esc(release.name)}</h1>`;
    html += `<table><tbody>`;
    html += `<tr><th>프로젝트</th><td>${esc(projectKey)}</td></tr>`;
    html += `<tr><th>상태</th><td>${esc(statusText)}</td></tr>`;
    html += `<tr><th>릴리즈 날짜</th><td>${esc(releasedDate)}</td></tr>`;
    html += `<tr><th>총 티켓</th><td><strong>${totalCount}</strong>개</td></tr>`;
    if (release.description) {
      html += `<tr><th>설명</th><td>${esc(release.description)}</td></tr>`;
    }
    html += `</tbody></table>`;

    // 변경 사항 통계
    html += `<h2>📊 변경 사항 통계</h2>`;
    html += `<table><tbody>`;
    html += `<tr><th>이슈 타입</th><th>개수</th></tr>`;
    for (const [type, count] of Object.entries(typeStats).sort((a, b) => b[1] - a[1])) {
      html += `<tr><td>${esc(type)}</td><td>${count}</td></tr>`;
    }
    html += `</tbody></table>`;

    // 직무 그룹별 티켓 목록
    html += `<h2>👥 직무 그룹별 티켓 목록</h2>`;
    const groupKeys = Object.keys(grouped).sort();
    for (const groupId of groupKeys) {
      const list = grouped[groupId];
      html += `<h3>[${esc(groupId)}] <em>${list.length}개</em></h3>`;
      html += `<table><tbody><tr><th>키</th><th>제목</th><th>타입</th><th>상태</th><th>담당자</th></tr>`;
      for (const issue of list) {
        const key = issue.key;
        const summary = issue.fields.summary || '';
        const type = issue.fields.issuetype?.name || '';
        const status = issue.fields.status?.name || '';
        const assignee = issue.fields.assignee?.displayName || '(미할당)';
        const url = `https://${jiraDomain}/browse/${key}`;
        html += `<tr>`;
        html += `<td><a href="${esc(url)}">${esc(key)}</a></td>`;
        html += `<td>${esc(summary)}</td>`;
        html += `<td>${esc(type)}</td>`;
        html += `<td>${esc(status)}</td>`;
        html += `<td>${esc(assignee)}</td>`;
        html += `</tr>`;
      }
      html += `</tbody></table>`;
    }

    html += `<p><em>이 페이지는 Jira AI 통합 도우미가 자동 생성했습니다.</em></p>`;
    return html;
  }

  // ─── 버튼 클릭 ────────────────────────────────────────
  async function onButtonClick(_oldSettings) {
    // 재실행 가드: 이전 호출이 끝나기 전 중복 클릭을 차단.
    // (1회 수행 후 재실행 문제 — 이전 패널/SW 호출이 정리되지 않은 상태에서
    //  새 호출이 들어가면 sendResponse 콜백이 엉키는 경우가 있음)
    if (isRunning) {
      console.warn("[Jira AI] 이미 실행 중 — 중복 클릭 무시");
      return;
    }
    isRunning = true;
    // 이전 패널이 남아있다면 강제 정리 (이전 실행의 잔여 오버레이/리스너 제거)
    removePanel();

    const btn = document.getElementById("jira-ai-btn");
    if (btn) {
      btn.classList.add("loading");
      btn.textContent = "분석 중...";
    }

    // 최신 설정 매번 재로드 — 옵션에서 프롬프트 등을 수정하면 즉시 반영되도록
    const settings = await loadSettings();

    try {
      showPanel("loading", { step: 1, message: "이슈 정보를 가져오는 중..." });

      const issueKey = extractIssueKey();
      const jiraDomain = settings.jiraDomain || location.hostname;

      const issueRes = await msg("GET_JIRA_ISSUE_DETAIL", {
        jiraDomain,
        issueKey,
        jiraEmail: settings.jiraEmail,
        jiraToken: settings.jiraToken,
      });
      if (!issueRes.success)
        throw new Error("이슈 조회 실패: " + issueRes.error);

      const issue = issueRes.data;
      const issueTitle = issue.fields.summary || "";
      const projectKey = issue.fields.project.key;
      const attachments = issue.fields.attachment || [];
      const sprintField = issue.fields.customfield_10020;
      const fixVersions = issue.fields.fixVersions || [];

      updatePanel("loading", { step: 2, message: "첨부 파일 확인 중..." });

      // 1) excludeFromAI=true인 그룹은 AI 자동 배분에서 제외 (옵션 토글).
      // 2) 기획 직무 그룹은 항상 차단 (저장소에 남아 있어도 사용 안 함)
      const allGroups = (settings.groups || []).filter(
        (g) => !g.excludeFromAI && !isPlanningGroup(g),
      );
      if (allGroups.length === 0) {
        showPanel("error", {
          message:
            "AI 자동 배분 대상 그룹이 없습니다. 옵션에서 그룹을 등록하거나 'AI 자동 배분 제외' 토글을 해제해주세요.",
        });
        return;
      }
      const pdfFiles = attachments
        .filter((a) => a.mimeType === "application/pdf")
        .sort((a, b) => new Date(b.created) - new Date(a.created));

      // 그룹 분류 — 스토리 티켓 제목만 사용 (파일명·PDF 내용 무시)
      // 1차: 키워드 점수제 (빠르고 무료)
      let distributionGroups = selectDistributionGroups(issueTitle, allGroups, "");
      // 2차: 키워드 결과가 모호하거나 없으면 Claude AI 분류 폴백
      const isAmbiguous = distributionGroups.length === 0 || distributionGroups.length >= 3;
      if (isAmbiguous && settings.claudeApiKey) {
        updatePanel("loading", { step: 2, message: "AI 제목 분류 중..." });
        const classifyRes = await msg("CLASSIFY_BY_TITLE", {
          claudeApiKey: settings.claudeApiKey,
          title: issueTitle,
          groups: allGroups.map(g => ({
            id: g.id, name: g.name, description: g.description || ''
          }))
        });
        if (classifyRes?.success && classifyRes.groupIds?.length > 0) {
          const aiSelected = allGroups.filter(g => classifyRes.groupIds.includes(g.id));
          if (aiSelected.length > 0) {
            console.log("[Jira AI] AI 분류로 그룹 결정", { ai: aiSelected.map(g => g.id), keyword: distributionGroups.map(g => g.id) });
            distributionGroups = aiSelected;
          }
        }
      }
      // 매칭 0개 → 전체 그룹을 Claude에게 넘겨 본 분석 단계에서 판단 위임 (마지막 안전망)
      const groupsForAI =
        distributionGroups.length > 0 ? distributionGroups : allGroups;
      const matchedGroups = distributionGroups;
      const sheetLinks = extractSheetLinks();

      if (pdfFiles.length === 0 && sheetLinks.length === 0) {
        showPanel("error", {
          message:
            "분석할 PDF 첨부파일 또는 Google Sheets 링크를 찾을 수 없습니다.",
        });
        return;
      }

      updatePanel("loading", { step: 3, message: "Claude AI 분석 중..." });

      const epicsRes = await msg("GET_JIRA_EPICS", {
        jiraDomain,
        projectKey,
        jiraEmail: settings.jiraEmail,
        jiraToken: settings.jiraToken,
      });
      const existingEpics = epicsRes.success ? epicsRes.issues : [];

      let analysisResult;
      if (pdfFiles.length > 0) {
        analysisResult = await analyzePDFs(
          pdfFiles,
          settings,
          jiraDomain,
          issueTitle,
          groupsForAI,
          matchedGroups,
        );
      } else {
        analysisResult = await analyzeSheet(
          sheetLinks[0],
          settings,
          issueTitle,
          groupsForAI,
          matchedGroups,
        );
      }
      if (!analysisResult.success) throw new Error(analysisResult.error);

      const parsed = parseResponse(analysisResult.text);
      // groupsForAI로 빌드 — Claude가 다른 groupId 반환해도 무시되어 무관한 그룹 차단
      const tickets = buildTickets(
        parsed,
        groupsForAI,
        distributionGroups,
        existingEpics,
        issueTitle,
        sprintField,
        fixVersions,
        projectKey,
        { sheetName: analysisResult.sheetName || null },  // 시트 분석 시 시트명 전달
      );

      showPanel("result", {
        tickets,
        existingEpics,
        issueTitle,
        issueKey,
        jiraDomain,
        projectKey,
        settings,
        fileInfo:
          pdfFiles.length > 0
            ? { type: "pdf", current: pdfFiles[0], prev: pdfFiles[1] || null }
            : { type: "sheet", url: sheetLinks[0] },
      });
    } catch (err) {
      console.error("[Jira AI] 실행 중 오류", err);
      showPanel("error", { message: err.message || String(err) });
    } finally {
      // 항상 실행되어야 하는 정리 — 버튼 상태 복원 + 재실행 가드 해제.
      // (이 finally가 빠지면 isRunning이 true로 고정되어 재실행 불가)
      isRunning = false;
      const b = document.getElementById("jira-ai-btn");
      if (b) {
        b.classList.remove("loading");
        b.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>AI 업무 배분`;
      }
    }
  }

  // ─── 유틸 ─────────────────────────────────────────────
  function extractIssueKey() {
    const m =
      location.href.match(/\/browse\/([A-Z]+-\d+)/) ||
      location.href.match(/selectedIssue=([A-Z]+-\d+)/);
    return m ? m[1] : null;
  }

  function isPlanningGroup(g) {
    if (!g) return true;
    const id = String(g.id || "").trim().toLowerCase();
    const name = String(g.name || "").trim();
    return id === "기획" || id === "plan" || name === "기획";
  }

  // 스토리 제목 + PDF 파일명을 합쳐 키워드 매칭용 텍스트 생성
  function cleanMatchingText(title, extraText = "") {
    let cleaned = String(title || "").replace(/^\[기획\]\s*/, "");
    cleaned = cleaned.replace(/\s+기획\s*$/, "");
    const extra = String(extraText || "")
      .replace(/\.pdf$/i, "")
      .replace(/[_\-]+/g, " ");
    return `${cleaned} ${extra}`.toLowerCase().trim();
  }

  // 여러 그룹이 **동일 키워드**(예: "서비스")로 매칭되면 → 각 그룹에 동일 티켓 복제.
  // 서로 다른 키워드만 매칭(예: ADMIN "관리자" + WEB "웹")이면 점수제로 1개 그룹만 선택.
  function selectDistributionGroups(title, groups, extraText = "") {
    const cleaned = cleanMatchingText(title, extraText);
    if (!cleaned) return [];

    const groupMatches = [];
    for (const g of groups) {
      const keywords = (g.titleKeywords || []).filter(
        (kw) => kw && cleaned.includes(kw.toLowerCase()),
      );
      if (keywords.length > 0) groupMatches.push({ group: g, keywords });
    }
    if (groupMatches.length === 0) return [];

    const kwToGroupIds = new Map();
    for (const { group, keywords } of groupMatches) {
      for (const kw of keywords) {
        const k = kw.toLowerCase();
        if (!kwToGroupIds.has(k)) kwToGroupIds.set(k, new Set());
        kwToGroupIds.get(k).add(group.id);
      }
    }

    const sharedKw = [];
    const duplicateGroupIds = new Set();
    for (const [kw, ids] of kwToGroupIds) {
      if (ids.size >= 2) {
        sharedKw.push(kw);
        for (const id of ids) duplicateGroupIds.add(id);
      }
    }

    if (duplicateGroupIds.size >= 2) {
      const selected = groupMatches
        .filter((gm) => duplicateGroupIds.has(gm.group.id))
        .map((gm) => gm.group);
      console.log("[Jira AI] 공유 키워드 → 그룹별 중복 티켓", {
        title,
        extraText,
        cleaned,
        sharedKeywords: sharedKw,
        groups: selected.map((g) => g.id),
      });
      return selected;
    }

    return selectGroupsByTitle(title, groups, extraText);
  }

  // 제목·파일명 기반 단일 그룹 선택 (가장 구체적인 키워드가 이김)
  function selectGroupsByTitle(title, groups, extraText = "") {
    const cleaned = cleanMatchingText(title, extraText);
    if (!cleaned) return [];

    const scored = [];
    for (const g of groups) {
      const matches = (g.titleKeywords || []).filter(
        (kw) => kw && cleaned.includes(kw.toLowerCase()),
      );
      if (matches.length === 0) continue;
      const maxLen = Math.max(...matches.map((m) => m.length));
      const score = maxLen * 10 + matches.length;
      scored.push({ group: g, score, matches, maxLen });
    }
    if (scored.length === 0) return [];

    scored.sort((a, b) => b.score - a.score);
    const topScore = scored[0].score;
    const selected = scored.filter((s) => s.score >= topScore * 0.8);
    console.log("[Jira AI] 제목 기반 그룹 선택", {
      title,
      extraText,
      cleaned,
      scores: scored.map((s) => ({
        id: s.group.id,
        score: s.score,
        matches: s.matches,
      })),
      selected: selected.map((s) => s.group.id),
    });
    return selected.map((s) => s.group);
  }

  // 기존 함수 유지 (호환): 단순 OR 매칭 (Claude 힌트용)
  function findMatchedGroups(title, groups) {
    const stripped = title.replace(/^\[기획\]\s*/, "").toLowerCase();
    return groups.filter((g) =>
      (g.titleKeywords || []).some((kw) => stripped.includes(kw.toLowerCase())),
    );
  }

  function extractSheetLinks() {
    return Array.from(
      document.querySelectorAll('a[href*="docs.google.com/spreadsheets"]'),
    ).map((a) => a.href);
  }

  // ─── PDF 분석 ─────────────────────────────────────────
  // ─── 첨부파일 다운로드 (service worker 경유) ─────────────
  // content script 직접 fetch는 atlassianusercontent.com 리다이렉트에서 CORS로 차단됨
  // → host_permissions에 해당 도메인이 등록된 MV3 service worker에서 처리
  async function fetchAttachmentBase64(attachment, jiraDomain, settings) {
    // 1차: service worker 경유 (Basic Auth + 쿠키, CORS 우회)
    const swRes = await msg("FETCH_JIRA_ATTACHMENT", {
      jiraDomain,
      attachmentId: attachment.id,
      attachmentUrl: attachment.content,
      jiraEmail: settings.jiraEmail,
      jiraToken: settings.jiraToken,
    });
    if (swRes && swRes.success) return swRes;

    // 2차 폴백: content script 직접 fetch (동일 출처 응답만 처리 가능)
    const urls = [];
    if (attachment.id && jiraDomain)
      urls.push(
        `https://${jiraDomain}/rest/api/3/attachment/content/${attachment.id}`,
      );
    if (attachment.content) urls.push(attachment.content);

    for (const url of urls) {
      try {
        const res = await fetch(url, {
          credentials: "include",
          redirect: "follow",
        });
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if (buf.byteLength === 0) continue;
        const bytes = new Uint8Array(buf);
        let binary = "";
        for (let i = 0; i < bytes.length; i += 8192)
          binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return { success: true, base64: btoa(binary) };
      } catch (e) {
        continue;
      }
    }
    return (
      swRes || { success: false, error: "첨부파일 다운로드에 실패했습니다." }
    );
  }

  async function analyzePDFs(
    pdfFiles,
    settings,
    jiraDomain,
    issueTitle,
    allGroups,
    hintGroups,
  ) {
    const currRes = await fetchAttachmentBase64(
      pdfFiles[0],
      jiraDomain,
      settings,
    );
    if (!currRes.success)
      return { success: false, error: `PDF 다운로드 실패: ${currRes.error}` };

    let prevBase64 = null;
    let prevFilename = null;
    if (pdfFiles[1]) {
      const prevRes = await fetchAttachmentBase64(
        pdfFiles[1],
        jiraDomain,
        settings,
      );
      if (prevRes.success) {
        prevBase64 = prevRes.base64;
        prevFilename = pdfFiles[1].filename || null;
      }
    }

    // 이전 PDF가 실제로 비교 가능할 때만 "개정 문서" 모드. 없으면 최초 문서와 동일 처리.
    const isFirst = !prevBase64;
    const currentFilename = pdfFiles[0].filename || "(이름 없음)";
    const systemPrompt = buildSystemPrompt(
      issueTitle,
      allGroups,
      hintGroups,
      isFirst,
      settings.customPromptAddition,
      settings.basePromptTemplate,
      { currentFilename, prevFilename },
    );

    const revisionUserHint = prevFilename
      ? `개정 기획 문서입니다.\n현재(최신) PDF: "${currentFilename}"\n이전 PDF: "${prevFilename}"\n\n` +
        "1) 현재 문서의 버전 번호를 파악하세요.\n" +
        "2) **현재 문서 버전과 동일한 버전이 마킹(하이라이트·색상·스티커 등)에 표기된 페이지만** 티켓 후보로 하세요.\n" +
        "3) 마킹 버전 ≠ 현재 문서 버전 → 무시 (이미 반영된 과거 변경).\n" +
        "4) 각 티켓 description에 **마킹된 영역의 변경 내용**을 구체적으로 작성 (무엇이 어떻게 바뀌었는지).\n" +
        "5) 현재 버전과 일치하는 마킹이 없거나, 버전만 올리고 변경 마킹이 없으면 tickets: []"
      : "";

    return await msg("CALL_CLAUDE_API", {
      claudeApiKey: settings.claudeApiKey,
      systemPrompt,
      userMessage: isFirst
        ? `최초 등록 기획 문서입니다. 첨부 PDF("${currentFilename}") **전체를 기준**으로, ` +
          "이 문서에 정의된 **개발이 필요한 모든 페이지**를 검토하여 페이지별 티켓을 생성해주세요. " +
          "이전 버전 비교·변경 마킹 규칙은 적용하지 마세요. 표지/목차 등 작업 없는 페이지만 제외하세요."
        : revisionUserHint +
          "\n위 규칙에 따라, 현재 문서 버전과 일치하는 마킹이 있는 페이지만 티켓을 생성해주세요.",
      pdfBase64: currRes.base64,
      pdfBase64Prev: prevBase64,
    });
  }

  // ─── Google Sheets 분석 ───────────────────────────────
  async function analyzeSheet(
    sheetUrl,
    settings,
    issueTitle,
    allGroups,
    hintGroups,
  ) {
    // SW 경유 — content script 직접 fetch는 docs.google.com에 CORS 차단됨.
    // SW는 host_permissions(docs.google.com, sheets.googleapis.com)로 CORS 우회.
    const fetchRes = await msg("FETCH_GOOGLE_SHEET", {
      sheetUrl,
      googleApiKey: settings.googleApiKey,
      googleServiceAccount: settings.googleServiceAccount,
    });
    if (!fetchRes || !fetchRes.success) {
      return {
        success: false,
        error: "Google Sheets 접근 실패: " + (fetchRes?.error || "알 수 없는 오류"),
      };
    }

    // 시트명을 외부로 노출 (티켓 제목에 포함하기 위해)
    const sheetName = fetchRes.sheetName || '';
    const analysisRes = await msg("CALL_CLAUDE_API", {
      claudeApiKey: settings.claudeApiKey,
      systemPrompt:
        buildSystemPrompt(
          issueTitle,
          allGroups,
          hintGroups,
          true,
          settings.customPromptAddition,
          settings.basePromptTemplate,
        ) +
        `\n\n시트의 각 행을 페이지처럼 취급하세요. 명확한 작업 단위(예: 모듈/기능별 행)로 그룹화하여 티켓을 생성하세요.\n시트명: "${sheetName}"`,
      userMessage: `Google Sheets 데이터 (시트: ${sheetName || 'unknown'}, 출처: ${fetchRes.source || 'unknown'}):\n\n${fetchRes.text}\n\n행 단위로 작업을 배분해주세요.`,
      pdfBase64: null,
      pdfBase64Prev: null,
    });
    // sheetName을 결과에 첨부 — buildTickets가 제목에 포함할 수 있도록
    if (analysisRes && analysisRes.success) {
      analysisRes.sheetName = sheetName;
    }
    return analysisRes;
  }

  // 시스템 프롬프트 빌드 — 사용자가 옵션에서 편집한 템플릿을 사용하며,
  // {{변수}} 자리표시자를 런타임 값으로 치환한다.
  // 지원 변수: issueTitle, coreTitle, groupDesc, allowedIds,
  //          modeLabel, modeInstructions, descriptionHint
  function buildSystemPrompt(
    issueTitle,
    allGroups,
    hintGroups,
    isFirst,
    customAddition,
    customTemplate,
    docFiles = {},
  ) {
    const groupDesc = allGroups
      .map((g) => {
        const kws = (g.titleKeywords || []).join(", ");
        const desc = g.description ? ` — ${g.description}` : "";
        const kwLine = kws ? ` (키워드: ${kws})` : "";
        return `- [${g.id}] ${g.name}${kwLine}${desc}`;
      })
      .join("\n");

    const allowedIds = allGroups.map((g) => g.id).join(", ");
    const coreTitle = issueTitle.replace(/^\[기획\]\s*/, "").trim();

    const modeLabel = isFirst ? "최초 등록 문서" : "개정 문서 (버전·마킹 기준)";
    const currentDocFilename = docFiles.currentFilename || "";
    const prevDocFilename = docFiles.prevFilename || "";
    const modeInstructions = isFirst
      ? `- **최초 등록 문서** — 이전 버전 비교·변경 마킹 판단 규칙을 **적용하지 마세요**.\n` +
        `- 현재 PDF("${currentDocFilename}") **전체**를 기준으로 검토합니다.\n` +
        `- 화면·기능·플로우·정책 등 **개발이 필요한 모든 페이지**마다 1개 티켓 생성 (표지·목차·빈 페이지만 제외).\n` +
        `- summary: 기능명만 (페이지 번호 금지).\n` +
        `- description 첫 줄: "대상 페이지: P{번호}", 이어서 해당 페이지의 **개발 작업 내용**을 3-5줄로 구체 작성.`
      : `- **개정 문서** — 이전 PDF("${prevDocFilename}")와 현재 PDF("${currentDocFilename}")가 함께 제공됩니다.\n` +
        `- 현재 문서의 **버전 번호**를 파일명·표지·머리말/꼬리말에서 파악하세요.\n` +
        `- **변경 마킹**(하이라이트, 색상 배경, 스티커, 수정 표시 등)이 있는 페이지를 찾으세요.\n` +
        `- **마킹에 적힌 버전 = 현재 문서 버전**인 페이지만 티켓 생성.\n` +
        `- 마킹 버전 ≠ 현재 문서 버전 → 해당 마킹/페이지 무시 (이미 반영된 과거 변경).\n` +
        `- 문서 버전만 올렸고 **현재 버전과 일치하는 마킹**이 없으면 tickets: [].\n` +
        `- summary: 기능명만. description 첫 줄: "대상 페이지: P{번호}".\n` +
        `- description 본문: **마킹된 영역에서 변경된 내용**을 상세히 작성 (변경 전/후, UI·문구·정책·플로우 등 3-5줄).\n` +
        `- 현재 PDF에만 있는 신규 페이지는 마킹 없어도 신규 작업 티켓 1개 가능.`;
    const descriptionHint = isFirst
      ? '첫 줄 "대상 페이지: P{n}" 후, 해당 페이지 개발 작업 3-5줄'
      : '첫 줄 "대상 페이지: P{n}" 후, 마킹된 변경 내용 상세 3-5줄 (변경 전/후 포함)';

    const template =
      customTemplate && customTemplate.trim()
        ? customTemplate
        : DEFAULT_PROMPT_TEMPLATE;

    const vars = {
      issueTitle,
      coreTitle,
      groupDesc,
      allowedIds,
      modeLabel,
      modeInstructions,
      descriptionHint,
    };

    let prompt = template.replace(
      /\{\{(\w+)\}\}/g,
      (m, key) => (key in vars ? vars[key] : m),
    );

    // 사용자 추가 지시사항 — 옵션 페이지의 "추가 지시사항" 입력값
    if (customAddition && customAddition.trim()) {
      prompt += `\n\n## 추가 지시사항 (사용자 정의)\n${customAddition.trim()}`;
    }

    return prompt;
  }

  // 프롬프트 미리보기용 (옵션 페이지에서 호출 가능하도록 외부 노출)
  // window.JiraAiBuildPromptPreview = buildSystemPrompt;

  // ─── 응답 파싱 ────────────────────────────────────────
  function parseResponse(text) {
    try {
      return JSON.parse(text.replace(/```json\n?|\n?```/g, "").trim());
    } catch (e) {
      return { tickets: [] };
    }
  }

  // summary에서 P{n} 접두사 제거 (Claude가 제목에 페이지를 넣은 경우 대비)
  function stripPageFromSummary(text) {
    return String(text || "")
      .replace(/^P\d+\s*[-–:]\s*/i, "")
      .trim();
  }

  // 페이지 번호는 Jira 제목이 아닌 description에 표기
  function formatDescriptionWithPage(page, description) {
    const body = String(description || "").trim();
    if (typeof page !== "number" || page <= 0) return body;
    const pageLine = `대상 페이지: P${page}`;
    if (/^대상\s*페이지\s*:/i.test(body)) return body;
    return body ? `${pageLine}\n\n${body}` : pageLine;
  }

  function buildOneTicket(t, group, epicBaseName, existingEpics, sprintField, fixVersions, projectKey, sheetName) {
    let epicKey = group.epicKey || null;
    let epicAutoCreate = false;

    if (!epicKey) {
      const targetName = `[${group.id}] ${epicBaseName}`;
      const found = existingEpics.find(
        (e) => e.fields.summary.toLowerCase() === targetName.toLowerCase(),
      );
      epicKey = found ? found.key : null;
      epicAutoCreate = !found;
    }

    const cleanSummary = stripPageFromSummary(t.summary);
    // Google Sheets 분석인 경우: [GROUP] {sheetName} {title} 형식
    // PDF 분석인 경우: [GROUP] {title} 형식 (기존)
    const sheetPrefix = sheetName ? `${sheetName} ` : "";

    return {
      page: t.page || null,
      groupId: group.id,
      groupName: group.name,
      groupColor: group.color,
      summary: `[${group.id}] ${sheetPrefix}${cleanSummary}`,
      description: formatDescriptionWithPage(t.page, t.description),
      priority: t.priority || "Medium",
      projectKey,
      epicKey,
      epicAutoCreate,
      epicAutoName: `[${group.id}] ${epicBaseName}`,
      sprintId: extractSprintId(sprintField),
      fixVersionIds: fixVersions.map((v) => v.id),
      fixVersionNames: fixVersions.map((v) => v.name),
    };
  }

  // ─── 티켓 빌드 ────────────────────────────────────────
  // distributionGroups가 2개 이상이면 페이지당 Claude 결과를 각 그룹에 복제 (공유 키워드).
  function buildTickets(
    parsed,
    allGroups,
    distributionGroups,
    existingEpics,
    issueTitle,
    sprintField,
    fixVersions,
    projectKey,
    options = {},
  ) {
    const epicBaseName = issueTitle.replace(/^\[기획\]\s*/, "").trim();
    const sheetName = options.sheetName || null;  // Google Sheets 분석 시 시트명
    const fanOut =
      distributionGroups && distributionGroups.length >= 2
        ? distributionGroups
        : null;

    const results = [];
    for (const t of parsed.tickets || []) {
      const groupsToEmit = fanOut
        ? fanOut
        : (() => {
            const g = allGroups.find((x) => x.id === t.groupId);
            return g ? [g] : [];
          })();

      if (!fanOut && groupsToEmit.length === 0) {
        console.warn("[Jira AI] 알 수 없는 groupId 무시", t.groupId, t);
        continue;
      }

      for (const group of groupsToEmit) {
        results.push(
          buildOneTicket(
            t,
            group,
            epicBaseName,
            existingEpics,
            sprintField,
            fixVersions,
            projectKey,
            sheetName,
          ),
        );
      }
    }

    if (fanOut) {
      console.log("[Jira AI] 공유 키워드 티켓 복제", {
        groups: fanOut.map((g) => g.id),
        pages: (parsed.tickets || []).length,
        totalTickets: results.length,
      });
    }

    return results;
  }

  function extractSprintId(sprintField) {
    if (!sprintField) return null;
    if (Array.isArray(sprintField) && sprintField.length > 0)
      return sprintField[0].id;
    if (typeof sprintField === "object") return sprintField.id;
    return null;
  }

  // ─── 패널 UI ──────────────────────────────────────────
  function showPanel(type, data) {
    removePanel();
    const overlay = document.createElement("div");
    overlay.id = "jira-ai-overlay";
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) removePanel();
    });
    const panel = document.createElement("div");
    panel.id = "jira-ai-panel";

    // 모든 패널 공통: close/cancel/done 클릭 시 닫기 (이벤트 위임).
    // capture 단계에서 가로채 자식 listener의 stopPropagation 영향을 받지 않도록.
    // innerHTML 재작성으로 자식 핸들러가 분리되는 케이스에서도 닫기 동작 보장.
    panel.addEventListener(
      "click",
      (e) => {
        const closeBtn = e.target.closest(
          "#jira-ai-close, #jira-ai-cancel, #jira-ai-done",
        );
        if (closeBtn) {
          e.preventDefault();
          e.stopPropagation();
          removePanel();
        }
      },
      true, // capture
    );

    // ESC 키로 닫기 — 핸들러 leak 방지를 위해 단일 인스턴스 재사용.
    if (escHandler) document.removeEventListener("keydown", escHandler);
    escHandler = (e) => {
      if (e.key === "Escape") removePanel();
    };
    document.addEventListener("keydown", escHandler);

    if (type === "loading") panel.innerHTML = renderLoading(data);
    else if (type === "result") {
      panel.innerHTML = renderResult(data);
      attachResultEvents(panel, data);
    } else if (type === "preview") {
      panel.innerHTML = renderPreview(data);
      attachPreviewEvents(panel);
    } else if (type === "success") {
      panel.innerHTML = renderSuccess(data);
      attachSuccessEvents(panel, data);
    } else {
      panel.innerHTML = renderError(data);
    }

    overlay.appendChild(panel);
    document.body.appendChild(overlay);
  }

  function updatePanel(type, data) {
    const p = document.getElementById("jira-ai-panel");
    if (p && type === "loading") p.innerHTML = renderLoading(data);
  }
  // removePanel: 잔여 오버레이가 여러 개일 가능성도 처리 (방어적).
  // ESC 핸들러도 함께 정리해서 leak 방지.
  function removePanel() {
    document
      .querySelectorAll("#jira-ai-overlay")
      .forEach((o) => o.remove());
    if (escHandler) {
      document.removeEventListener("keydown", escHandler);
      escHandler = null;
    }
  }

  function renderLoading({ step, message }) {
    const steps = ["이슈 정보 조회", "첨부 파일 확인", "AI 분석"];
    const stepsHtml = steps
      .map((s, i) => {
        const n = i + 1,
          cls = n < step ? "done" : n === step ? "active" : "";
        return `${i > 0 ? '<div class="ai-step-divider"></div>' : ""}
      <div class="ai-step ${cls}"><div class="ai-step-num">${n < step ? "✓" : n}</div><span>${s}</span></div>`;
      })
      .join("");
    // 로딩 패널에도 close 버튼 노출 — 분석이 길어지거나 실수로 눌렀을 때 즉시 취소 가능.
    return `
      <div class="panel-header">
        <h2><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#7C3AED" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>AI 업무 배분</h2>
        <button class="panel-close" id="jira-ai-close" title="닫기">✕</button>
      </div>
      <div class="panel-body">
        <div class="ai-steps">${stepsHtml}</div>
        <div class="ai-loading"><div class="ai-spinner"></div><span>${message}</span></div>
      </div>`;
  }

  function renderResult({ tickets, fileInfo }) {
    const fileHtml =
      fileInfo.type === "pdf"
        ? `<div class="ai-file-info"><div class="file-icon">📄</div><div class="file-meta">
           <div class="file-name">${fileInfo.current.filename} <span class="ai-badge-new">최신</span></div>
           <div class="file-detail">${fileInfo.prev ? `이전(${fileInfo.prev.filename})과 비교` : "최초 등록 — 전체 기준 배분"}</div>
         </div></div>`
        : `<div class="ai-file-info"><div class="file-icon">📊</div><div class="file-meta">
           <div class="file-name">Google Sheets</div><div class="file-detail">노란색 변경 셀 기준</div>
         </div></div>`;

    const grouped = {};
    tickets.forEach((t) => {
      (grouped[t.groupId] = grouped[t.groupId] || []).push(t);
    });

    const ticketsHtml = Object.entries(grouped)
      .map(([gid, list]) => {
        const g = list[0];
        const cards = list
          .map(
            (t, i) => `
        <div class="ai-ticket-card" data-gid="${gid}" data-idx="${i}">
          <div class="ticket-summary">${t.summary}</div>
          <div class="ticket-desc">${t.description}</div>
          <div class="ticket-meta">
            <span class="ticket-tag" style="background:${g.groupColor}20;color:${g.groupColor};">${t.priority}</span>
            ${t.epicAutoCreate ? `<span class="ticket-tag" style="background:#FEF3C7;color:#92400E;">🆕 에픽 자동생성: ${t.epicAutoName}</span>` : t.epicKey ? `<span class="ticket-tag" style="background:#D1FAE5;color:#065F46;">Epic: ${t.epicKey}</span>` : ""}
            ${t.fixVersionNames.length ? `<span class="ticket-tag" style="background:#DBEAFE;color:#1E40AF;">🏷 ${t.fixVersionNames.join(", ")}</span>` : ""}
            ${t.sprintId ? `<span class="ticket-tag" style="background:#F3E8FF;color:#6B21A8;">🏃 스프린트 매핑</span>` : ""}
          </div>
          <button class="ticket-remove" data-gid="${gid}" data-idx="${i}">✕</button>
        </div>`,
          )
          .join("");
        return `<div class="ai-role-group">
        <div class="ai-role-label" style="color:${g.groupColor};">
          <span class="ticket-tag" style="background:${g.groupColor}20;color:${g.groupColor};border:1px solid ${g.groupColor}40;">${gid}</span>
          ${g.groupName} · ${list.length}개
        </div>${cards}</div>`;
      })
      .join("");

    return `
      <div class="panel-header">
        <h2><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#7C3AED" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5M2 12l10 5 10-5"/></svg>AI 업무 배분 결과</h2>
        <button class="panel-close" id="jira-ai-close">✕</button>
      </div>
      <div class="panel-body">
        ${fileHtml}
        <div id="ai-tickets-container">${ticketsHtml || '<p style="color:#6B7280;font-size:14px;">분석된 티켓이 없습니다.</p>'}</div>
      </div>
      <div class="panel-footer">
        <button class="btn-secondary" id="jira-ai-cancel">취소</button>
        <button class="btn-primary" id="jira-ai-create" ${tickets.length === 0 ? "disabled" : ""}>티켓 ${tickets.length}개 생성</button>
      </div>`;
  }

  function renderError({ message }) {
    const escaped = String(message ?? '').replace(/\n/g, '<br>');
    return `
      <div class="panel-header"><h2>오류</h2><button class="panel-close" id="jira-ai-close">✕</button></div>
      <div class="panel-body">
        <div class="ai-result-error">⚠️ ${escaped}</div>
        <p style="font-size:13px;color:#6B7280;margin-top:10px;">확장팩 설정에서 API 키와 직무 그룹 설정을 확인해주세요.</p>
      </div>
      <div class="panel-footer"><button class="btn-secondary" id="jira-ai-cancel">닫기</button></div>`;
  }

  // ─── Confluence 미리보기 패널 ───────────────────────────
  function renderPreview({ pageTitle, releaseName, ticketCount, existingPage, confluenceArgs }) {
    const updateNotice = existingPage
      ? `<div style="background:#FEF3C7;border:1px solid #FCD34D;padding:10px 14px;border-radius:6px;margin-bottom:14px;color:#78350F;font-size:13px;line-height:1.6;">
           ⚠️ <strong>같은 제목의 페이지가 이미 존재합니다.</strong><br>
           "게시" 클릭 시 기존 페이지를 <strong>업데이트</strong>합니다 (현재 버전 v${existingPage.currentVersion} → v${existingPage.currentVersion + 1}).
         </div>`
      : `<div style="background:#DBEAFE;border:1px solid #93C5FD;padding:10px 14px;border-radius:6px;margin-bottom:14px;color:#1E3A8A;font-size:13px;">
           ✨ <strong>신규 페이지로 생성</strong>됩니다.
         </div>`;

    return `
      <div class="panel-header">
        <h2>📝 Confluence 페이지 미리보기</h2>
        <button class="panel-close" id="jira-ai-close">✕</button>
      </div>
      <div class="panel-body">
        ${updateNotice}
        <div style="background:#F9FAFB;border:1px solid #E5E7EB;padding:12px 14px;border-radius:6px;margin-bottom:14px;font-size:13px;line-height:1.7;">
          <div><strong>제목:</strong> ${escapeHtml(pageTitle)}</div>
          <div><strong>Release:</strong> ${escapeHtml(releaseName)}</div>
          <div><strong>티켓 수:</strong> ${ticketCount}개</div>
          <div><strong>Space:</strong> ${escapeHtml(confluenceArgs.confluenceSpaceKey)}${confluenceArgs.confluenceParentId ? ` · Parent: ${escapeHtml(confluenceArgs.confluenceParentId)}` : ' (루트)'}</div>
        </div>
        <div style="font-size:12px;color:#6B7280;margin-bottom:6px;">↓ 미리보기</div>
        <div id="ai-confluence-preview" style="background:#fff;border:1px solid #E5E7EB;padding:18px;border-radius:6px;max-height:420px;overflow-y:auto;font-size:13px;line-height:1.6;">
          ${confluenceArgs.storageHtml}
        </div>
      </div>
      <div class="panel-footer">
        <button class="btn-secondary" id="jira-ai-cancel">취소</button>
        <button class="btn-primary" id="jira-ai-confluence-post">${existingPage ? '🔄 업데이트' : '🚀 Confluence에 게시'}</button>
      </div>`;
  }

  function attachPreviewEvents(panel) {
    panel.addEventListener("click", (e) => {
      if (e.target.closest("#jira-ai-confluence-post")) {
        e.stopPropagation();
        postConfluencePageFromPreview();
      }
    });
    // 미리보기 영역 테이블 기본 스타일 강제 (Confluence 스토리지 포맷의 테이블이 깨끗하게 보이도록)
    const previewEl = panel.querySelector("#ai-confluence-preview");
    if (previewEl) {
      previewEl.querySelectorAll("table").forEach(t => {
        t.style.cssText = "width:100%;border-collapse:collapse;margin:8px 0;";
      });
      previewEl.querySelectorAll("th, td").forEach(c => {
        c.style.cssText = "border:1px solid #E5E7EB;padding:6px 10px;text-align:left;font-size:12px;";
      });
      previewEl.querySelectorAll("th").forEach(c => {
        c.style.background = "#F3F4F6";
        c.style.fontWeight = "600";
      });
      previewEl.querySelectorAll("h1").forEach(h => h.style.cssText = "font-size:20px;font-weight:600;margin:12px 0 8px;");
      previewEl.querySelectorAll("h2").forEach(h => h.style.cssText = "font-size:16px;font-weight:600;margin:14px 0 8px;color:#1F2937;");
      previewEl.querySelectorAll("h3").forEach(h => h.style.cssText = "font-size:14px;font-weight:600;margin:10px 0 6px;color:#374151;");
      previewEl.querySelectorAll("a").forEach(a => {
        a.style.color = "#0052CC";
        a.style.textDecoration = "underline";
      });
    }
  }

  // ─── Confluence 게시 완료 패널 ──────────────────────────
  function renderSuccess({ title, pageUrl, isUpdate, oldVersion, newVersion }) {
    const headerText = isUpdate ? '✅ Confluence 페이지 업데이트 완료' : '✅ Confluence 페이지 생성 완료';
    const versionInfo = isUpdate
      ? `<div style="margin-top:8px;font-size:13px;color:#374151;">버전: <strong>v${oldVersion}</strong> → <strong>v${newVersion}</strong></div>`
      : '';

    return `
      <div class="panel-header">
        <h2>${headerText}</h2>
        <button class="panel-close" id="jira-ai-close">✕</button>
      </div>
      <div class="panel-body">
        <div class="ai-result-success" style="line-height:1.6;">
          <div style="font-size:15px;font-weight:600;color:#065F46;">${escapeHtml(title)}</div>
          ${versionInfo}
        </div>
        <div style="margin-top:14px;font-size:12px;color:#6B7280;margin-bottom:6px;">페이지 링크:</div>
        <div style="background:#F9FAFB;border:1px solid #E5E7EB;padding:10px 12px;border-radius:6px;word-break:break-all;font-size:12px;font-family:'SF Mono',monospace;">
          <a href="${escapeHtml(pageUrl)}" target="_blank" style="color:#0052CC;">${escapeHtml(pageUrl)}</a>
        </div>
        <div style="display:flex;gap:8px;margin-top:10px;">
          <button class="btn-secondary" id="jira-ai-copy-url" style="font-size:12px;padding:6px 12px;">📋 링크 복사</button>
          <button class="btn-secondary" id="jira-ai-open-page" style="font-size:12px;padding:6px 12px;">🔗 페이지 열기</button>
        </div>
      </div>
      <div class="panel-footer">
        <button class="btn-primary" id="jira-ai-done">완료</button>
      </div>`;
  }

  function attachSuccessEvents(panel, data) {
    panel.addEventListener("click", (e) => {
      if (e.target.closest("#jira-ai-open-page")) {
        e.stopPropagation();
        window.open(data.pageUrl, '_blank', 'noopener');
      } else if (e.target.closest("#jira-ai-copy-url")) {
        e.stopPropagation();
        navigator.clipboard?.writeText(data.pageUrl).then(() => {
          const btn = panel.querySelector("#jira-ai-copy-url");
          if (btn) {
            const original = btn.innerHTML;
            btn.innerHTML = '✓ 복사됨';
            setTimeout(() => { btn.innerHTML = original; }, 1500);
          }
        });
      }
    });
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
    );
  }

  function attachResultEvents(panel, data) {
    // close/cancel/done은 showPanel의 위임 핸들러가 처리.
    // 여기선 ticket-remove와 jira-ai-create만 처리.
    panel.addEventListener("click", (e) => {
      const rb = e.target.closest(".ticket-remove");
      if (rb) {
        rb.closest(".ai-ticket-card").remove();
        const rem = panel.querySelectorAll(".ai-ticket-card").length;
        const btn = panel.querySelector("#jira-ai-create");
        if (btn) {
          btn.textContent = `티켓 ${rem}개 생성`;
          btn.disabled = rem === 0;
        }
        return;
      }
      const createBtn = e.target.closest("#jira-ai-create");
      if (createBtn && !createBtn.disabled) {
        e.stopPropagation();
        onCreateTickets(panel, data);
      }
    });
  }

  async function onCreateTickets(panel, data) {
    const { jiraDomain, settings } = data;
    const createBtn = panel.querySelector("#jira-ai-create");
    if (createBtn) {
      createBtn.disabled = true;
      createBtn.textContent = "생성 중...";
    }

    const tickets = [];
    panel.querySelectorAll(".ai-ticket-card").forEach((card) => {
      const gid = card.dataset.gid;
      const orig = data.tickets.find(
        (t) =>
          t.groupId === gid &&
          card.querySelector(".ticket-summary")?.textContent === t.summary,
      );
      if (orig) tickets.push(orig);
    });

    const result = await msg("CREATE_JIRA_TICKETS", {
      jiraDomain,
      tickets,
      jiraEmail: settings.jiraEmail,
      jiraToken: settings.jiraToken,
    });

    // SW 통신 자체가 실패한 경우(result.results 누락) — 에러 패널로 안전 전환.
    // (이 분기를 안 만들면 result.results.filter에서 TypeError가 나서
    //  패널이 "생성 중..."에서 멈춤)
    if (!result || !Array.isArray(result.results)) {
      const errMsg = result?.error || "티켓 생성 중 알 수 없는 오류가 발생했습니다.";
      console.error("[Jira AI] CREATE_JIRA_TICKETS 실패", result);
      showPanel("error", { message: errMsg });
      return;
    }

    const success = result.results.filter((r) => r.success);
    const failed = result.results.filter((r) => !r.success);

    const escape = (s) =>
      String(s ?? "").replace(
        /[&<>"']/g,
        (c) =>
          ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;",
          })[c],
      );

    const successHtml = success
      .map(
        (r) => `
      <div style="font-size:13px;padding:6px 0;border-bottom:1px solid #F3F4F6;">
        <a href="https://${jiraDomain}/browse/${r.key}" target="_blank" style="color:#7C3AED;font-weight:500;">${escape(r.key)}</a>
        <span style="color:#6B7280;margin-left:8px;">${escape(r.summary)}</span>
      </div>`,
      )
      .join("");

    const failedHtml = failed
      .map(
        (r) => `
      <div style="font-size:13px;padding:8px 10px;margin-top:6px;background:#FEF2F2;border:1px solid #FECACA;border-radius:6px;">
        <div style="color:#991B1B;font-weight:500;">${escape(r.summary)}</div>
        <div style="color:#7F1D1D;font-size:12px;margin-top:4px;white-space:pre-wrap;word-break:break-word;">${escape(r.error)}</div>
      </div>`,
      )
      .join("");

    panel.querySelector(".panel-body").innerHTML = `
      <div class="${failed.length && !success.length ? "ai-result-error" : "ai-result-success"}">
        ${success.length ? `✅ ${success.length}개 티켓 생성 완료` : ""}
        ${success.length && failed.length ? " · " : ""}
        ${failed.length ? `⚠️ ${failed.length}개 실패` : ""}
      </div>
      ${successHtml ? `<div style="margin-top:12px;">${successHtml}</div>` : ""}
      ${failedHtml ? `<div style="margin-top:12px;"><div style="font-size:12px;color:#6B7280;margin-bottom:6px;">실패한 티켓 (에러 메시지로 원인 확인):</div>${failedHtml}</div>` : ""}`;
    // 완료 버튼은 패널 위임 핸들러(#jira-ai-done)로도 닫히지만,
    // capture 단계 위임이 어떤 이유로 동작 안 해도 닫히도록 직접 핸들러도 부착.
    panel.querySelector(".panel-footer").innerHTML =
      `<button class="btn-primary" id="jira-ai-done">완료</button>`;
    panel
      .querySelector("#jira-ai-done")
      ?.addEventListener("click", removePanel);
  }

  // ─── 설정 로드 ────────────────────────────────────────
  function loadSettings() {
    return new Promise((resolve) =>
      chrome.storage.sync.get(
        {
          claudeApiKey: "",
          jiraEmail: "",
          jiraToken: "",
          jiraDomain: "",
          googleApiKey: "",
          googleServiceAccount: null,  // 서비스 계정 JSON (private_key 포함)
          confluenceSpaceKey: "",
          confluenceParentId: "",
          confluenceDomain: "",
          groups: [],
          customPromptAddition: "",
          basePromptTemplate: "",
        },
        (data) => {
          if (data.groups?.length) {
            const cleaned = data.groups.filter((g) => !isPlanningGroup(g));
            if (cleaned.length !== data.groups.length) {
              data.groups = cleaned;
              chrome.storage.sync.set({ groups: cleaned });
            }
          }
          resolve(data);
        },
      ),
    );
  }

  // 기본 시스템 프롬프트 템플릿 — 옵션 페이지에서 같은 문자열 사용.
  // 양쪽 동기화 필요 (content/content.js와 options/options.js 두 곳).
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

  // Service Worker 응답 안정화:
  // - MV3 SW는 비활성화 후 wake-up 시 첫 메시지 응답이 누락되는 경우가 있음
  // - sendMessage 콜백 미호출 → Promise 영구 hang → 두 번째 실행에서 버튼이 영원히 로딩 상태
  // → 짧은 타임아웃 + chrome.runtime.lastError 처리 + 자동 재시도
  //
  // 타임아웃은 작업별로 다르게 (기본 90s — Claude API 분석은 60s+ 걸릴 수 있음).
  // 재시도는 "응답 누락 계열" 에러에서만 — Claude API 실제 에러는 재시도하지 않음.
  function msg(type, payload, timeoutMs = 90000) {
    const sendOnce = () =>
      new Promise((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          resolve({
            success: false,
            error: `Service Worker 응답 시간 초과 (${timeoutMs / 1000}s) — 재시도 가능`,
          });
        }, timeoutMs);
        try {
          chrome.runtime.sendMessage({ type, payload }, (response) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (chrome.runtime.lastError) {
              resolve({
                success: false,
                error: chrome.runtime.lastError.message,
              });
            } else if (response === undefined) {
              resolve({
                success: false,
                error: "Service Worker 빈 응답 (재시도 필요)",
              });
            } else {
              resolve(response);
            }
          });
        } catch (e) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve({ success: false, error: e.message });
        }
      });

    // 최대 2회 재시도 (총 3회). SW wake-up/포트 끊김/응답 누락 케이스만.
    const isRetryable = (res) =>
      res &&
      !res.success &&
      /빈 응답|message port closed|receiving end does not exist|extension context invalidated|시간 초과/i.test(
        res.error || "",
      );

    return (async () => {
      let last = await sendOnce();
      for (let attempt = 1; attempt <= 2 && isRetryable(last); attempt++) {
        console.warn(
          `[Jira AI] SW 응답 실패 → ${attempt}/2 재시도`,
          type,
          last.error,
        );
        await new Promise((r) => setTimeout(r, 300 * attempt));
        last = await sendOnce();
      }
      return last;
    })();
  }

  // ─── 시작 ─────────────────────────────────────────────
  init();
})();
