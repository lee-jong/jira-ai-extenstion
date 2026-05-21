// background/service-worker.js

function isPlanningGroup(g) {
  if (!g) return true;
  const id = String(g.id || '').trim().toLowerCase();
  const name = String(g.name || '').trim();
  return id === '기획' || id === 'plan' || name === '기획';
}

async function migrateStoredGroups() {
  const data = await chrome.storage.sync.get({ groups: [] });
  if (!data.groups?.length) return;
  const cleaned = data.groups.filter((g) => !isPlanningGroup(g));
  if (cleaned.length !== data.groups.length) {
    await chrome.storage.sync.set({ groups: cleaned });
    console.log('[Jira AI] 기획 그룹 자동 제거 (storage 마이그레이션)');
  }
}

chrome.runtime.onInstalled.addListener(() => migrateStoredGroups());
chrome.runtime.onStartup?.addListener(() => migrateStoredGroups());

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handlers = {
    FETCH_JIRA_ATTACHMENT:   fetchJiraAttachment,
    FETCH_GOOGLE_SHEET:      fetchGoogleSheet,
    CALL_CLAUDE_API:         callClaudeAPI,
    CLASSIFY_BY_TITLE:       classifyByTitle,
    GET_JIRA_ISSUE_DETAIL:   getJiraIssueDetail,
    GET_JIRA_EPICS:          getJiraEpics,
    CREATE_JIRA_TICKETS:     createJiraTickets,
    GET_JIRA_RELEASE:        getJiraRelease,
    GET_JIRA_RELEASE_ISSUES: getJiraReleaseIssues,
    CHECK_CONFLUENCE_PAGE:   checkConfluencePage,
    CREATE_CONFLUENCE_PAGE:  createConfluencePage,
  };
  const handler = handlers[message.type];
  if (!handler) {
    sendResponse({ success: false, error: `알 수 없는 메시지 타입: ${message.type}` });
    return false;
  }
  // 핸들러가 throw하거나 reject해도 sendResponse가 반드시 호출되도록 보호.
  // 미호출 시 content script의 Promise가 hang → 두 번째 실행 시 무한 로딩 문제.
  Promise.resolve()
    .then(() => handler(message.payload))
    .then((result) => sendResponse(result))
    .catch((e) => {
      console.error('[Jira AI] 핸들러 예외', message.type, e);
      sendResponse({ success: false, error: `${message.type}: ${e.message}` });
    });
  return true;
});

// ─── 응답 안전 파싱 ───────────────────────────────────────
// res.json() 직접 호출 시 HTML 응답(로그인 페이지 등)이 오면 SyntaxError를 그대로 노출.
// 이 헬퍼는 본문을 text로 먼저 읽고 JSON 파싱 실패 시 어떤 호출/상태/본문 앞부분인지 노출.
async function safeJson(res, label) {
  const text = await res.text();
  const contentType = res.headers.get('content-type') || '';
  try {
    return JSON.parse(text);
  } catch (e) {
    const snippet = text.slice(0, 120).replace(/\s+/g, ' ').trim();
    const looksLikeHtml = /^<|<!doctype|<html/i.test(snippet);
    const reason = looksLikeHtml
      ? '응답이 JSON이 아닌 HTML입니다 (로그인 페이지 또는 SSO 리다이렉트 가능성)'
      : `응답이 JSON이 아닙니다 (Content-Type: ${contentType || '없음'})`;
    console.error(`[Jira AI] ${label} 응답 파싱 실패`, { status: res.status, contentType, snippet });
    throw new Error(`${label} ${reason} [HTTP ${res.status}] · 본문 앞부분: ${snippet}`);
  }
}

// ─── Jira 첨부파일 다운로드 ───────────────────────────────
// MV3 service worker는 host_permissions에 선언된 호스트에 대해 CORS 제약 없음
// → content script에서 발생하던 atlassianusercontent.com / api.media.atlassian.com
//   리다이렉트 CORS 차단 회피
async function fetchJiraAttachment({ jiraDomain, attachmentId, attachmentUrl, jiraEmail, jiraToken }) {
  const urls = [];
  if (attachmentId && jiraDomain) {
    urls.push(`https://${jiraDomain}/rest/api/3/attachment/content/${attachmentId}`);
  }
  if (attachmentUrl && !urls.includes(attachmentUrl)) {
    urls.push(attachmentUrl);
  }
  if (urls.length === 0) {
    return { success: false, error: '첨부파일 URL을 구성할 수 없습니다.' };
  }

  console.log('[Jira AI] 첨부파일 다운로드 시도', { jiraDomain, attachmentId, urls });

  const hasBasicAuth = !!(jiraEmail && jiraToken);
  const basicAuthHeader = hasBasicAuth
    ? `Basic ${btoa(`${jiraEmail}:${jiraToken}`)}`
    : null;

  // 시도 매트릭스: URL × (인증 헤더 유/무) × (credentials 유/무)
  // 헤더가 다를 때 CORS preflight 거동·리다이렉트 시 헤더 제거 등 다양한 케이스 대응
  const strategies = [];
  for (const url of urls) {
    if (hasBasicAuth) {
      strategies.push({ url, useAuth: true,  withCookies: true,  label: 'Basic Auth + cookies' });
    }
    strategies.push({ url, useAuth: false, withCookies: true,  label: 'cookies only' });
    if (hasBasicAuth) {
      strategies.push({ url, useAuth: true,  withCookies: false, label: 'Basic Auth only' });
    }
  }

  const attempts = [];
  for (const { url, useAuth, withCookies, label } of strategies) {
    const headers = { 'X-Atlassian-Token': 'no-check', 'Accept': 'application/pdf, */*' };
    if (useAuth && basicAuthHeader) headers['Authorization'] = basicAuthHeader;

    try {
      const res = await fetch(url, {
        credentials: withCookies ? 'include' : 'omit',
        redirect: 'follow',
        headers
      });
      const finalUrl = res.url || url;
      attempts.push({ url, label, status: res.status, finalUrl });

      if (!res.ok) {
        console.warn('[Jira AI] HTTP 실패', { url, label, status: res.status, finalUrl });
        continue;
      }
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0) {
        console.warn('[Jira AI] 빈 응답', { url, label, finalUrl });
        continue;
      }
      const bytes = new Uint8Array(buf);
      // PDF 매직 바이트 검증: %PDF- (0x25 0x50 0x44 0x46 0x2D)
      // HTML 로그인 페이지가 200으로 떨어지는 경우가 있어 실제 PDF인지 확인
      const isPdf = bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
      if (!isPdf) {
        const head = String.fromCharCode(...bytes.subarray(0, Math.min(120, bytes.length)))
          .replace(/\s+/g, ' ').trim();
        const looksLikeHtml = /^<|<!doctype|<html/i.test(head);
        console.warn('[Jira AI] PDF가 아님', { url, label, finalUrl, head });
        attempts[attempts.length - 1].notPdf = true;
        attempts[attempts.length - 1].head = head;
        attempts[attempts.length - 1].looksLikeHtml = looksLikeHtml;
        continue;
      }
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      }
      console.log('[Jira AI] 다운로드 성공', { url, label, bytes: buf.byteLength, finalUrl });
      return { success: true, base64: btoa(binary) };
    } catch (e) {
      console.warn('[Jira AI] fetch throw', { url, label, error: e.message });
      attempts.push({ url, label, error: e.message });
    }
  }

  console.error('[Jira AI] 모든 다운로드 시도 실패', attempts);

  // 가장 의미있는 마지막 에러를 사용자에게 노출
  const last = attempts[attempts.length - 1] || {};
  const lastMsg = last.error
    || (last.notPdf
        ? (last.looksLikeHtml
            ? `PDF가 아닌 HTML 응답 수신 (로그인 페이지 가능성) · 본문: ${last.head}`
            : `PDF가 아닌 응답 수신 · 본문: ${last.head}`)
        : (last.status ? `HTTP ${last.status}` : '알 수 없는 오류'));

  let hint;
  if (last.notPdf && last.looksLikeHtml) {
    hint = '인증 세션이 만료되었거나 SSO 리다이렉트가 발생했습니다. 같은 브라우저 탭에서 Jira에 정상 로그인되어 있는지 확인하거나, 옵션에서 Jira 이메일/API 토큰을 다시 입력해주세요.';
  } else if (last.error && /Failed to fetch/i.test(last.error)) {
    hint = '리다이렉트 대상 도메인 권한 누락이 의심됩니다. chrome://extensions 에서 확장팩을 "새로고침"해 host_permissions 변경을 반영한 뒤 다시 시도해주세요.';
  } else if (last.status === 401 || last.status === 403) {
    hint = 'API 토큰 또는 첨부파일 접근 권한이 거부되었습니다.';
  } else if (last.status === 404) {
    hint = '첨부파일을 찾을 수 없습니다 (삭제되었거나 ID 오류).';
  } else {
    hint = 'Service Worker 콘솔(chrome://extensions → Service Worker)에서 상세 로그를 확인해주세요.';
  }
  return { success: false, error: `${lastMsg} — ${hint}` };
}

// ─── Google Service Account OAuth (JWT bearer flow) ────────
// 사설 시트에 명시적 권한을 부여한 서비스 계정으로 안전하게 접근.
// 프로세스: PEM 개인키로 JWT 서명(RS256) → oauth2.googleapis.com에서 access_token 교환 → Bearer 인증.
function b64url(str) {
  return btoa(unescape(encodeURIComponent(str)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function b64urlBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

async function signJwtRS256(privateKeyPem, claim) {
  const header = { alg: 'RS256', typ: 'JWT' };

  // PEM(\n 포함) → DER ArrayBuffer
  const pemContents = privateKeyPem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\\n/g, '\n')      // JSON 문자열로 저장 시 \n 이스케이프된 경우 처리
    .replace(/\s+/g, '');
  if (!pemContents) throw new Error('private_key가 비어 있거나 형식이 잘못됨');

  let binaryDer;
  try {
    binaryDer = Uint8Array.from(atob(pemContents), c => c.charCodeAt(0));
  } catch (e) {
    throw new Error('private_key base64 디코딩 실패: ' + e.message);
  }

  const key = await crypto.subtle.importKey(
    'pkcs8',
    binaryDer.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const headerB64 = b64url(JSON.stringify(header));
  const payloadB64 = b64url(JSON.stringify(claim));
  const signingInput = `${headerB64}.${payloadB64}`;

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${b64urlBytes(new Uint8Array(signature))}`;
}

// 액세스 토큰 캐시 — SW 메모리 + chrome.storage.local (SW 재시작 후에도 유지)
let _cachedGoogleToken = null;

async function getGoogleAccessToken(serviceAccount) {
  if (!serviceAccount || !serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error('서비스 계정 JSON에 client_email/private_key 누락');
  }

  // 메모리 캐시 (1분 여유)
  if (_cachedGoogleToken &&
      _cachedGoogleToken.email === serviceAccount.client_email &&
      _cachedGoogleToken.expiresAt > Date.now() + 60_000) {
    return _cachedGoogleToken.token;
  }

  // 스토리지 캐시
  try {
    const stored = await chrome.storage.local.get('googleAccessToken');
    if (stored.googleAccessToken &&
        stored.googleAccessToken.email === serviceAccount.client_email &&
        stored.googleAccessToken.expiresAt > Date.now() + 60_000) {
      _cachedGoogleToken = stored.googleAccessToken;
      return _cachedGoogleToken.token;
    }
  } catch (e) { /* 무시 */ }

  // JWT 생성 및 교환
  const now = Math.floor(Date.now() / 1000);
  const claim = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600,
    iat: now
  };

  const jwt = await signJwtRS256(serviceAccount.private_key, claim);

  console.log('[Jira AI] Google OAuth 토큰 발급 요청', { email: serviceAccount.client_email });

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    }).toString()
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    let parsed;
    try { parsed = JSON.parse(errText); } catch {}
    const detail = parsed?.error_description || parsed?.error || errText.slice(0, 200);
    throw new Error(`OAuth 토큰 발급 실패 (HTTP ${res.status}): ${detail}`);
  }

  const data = await res.json();
  const tokenInfo = {
    token: data.access_token,
    email: serviceAccount.client_email,
    expiresAt: Date.now() + (data.expires_in * 1000)
  };
  _cachedGoogleToken = tokenInfo;

  try {
    await chrome.storage.local.set({ googleAccessToken: tokenInfo });
  } catch (e) { /* 무시 */ }

  console.log('[Jira AI] Google OAuth 토큰 발급 성공');
  return data.access_token;
}

// ─── Google Sheets 가져오기 ────────────────────────────────
// 전략 순서 (먼저 성공한 것이 채택됨):
//   0. Service Account JWT bearer (사설 시트 + 서비스 계정에 명시적 권한 부여 — 가장 안전)
//   1. API Key (공개 시트만 가능)
//   2. docs.google.com CSV export + 사용자 Google 쿠키
async function fetchGoogleSheet({ sheetUrl, googleApiKey, googleServiceAccount }) {
  const idMatch = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!idMatch) return { success: false, error: 'Google Sheets URL 파싱 실패' };
  const spreadsheetId = idMatch[1];
  const gidMatch = sheetUrl.match(/[#&?]gid=(\d+)/);
  const gid = gidMatch ? gidMatch[1] : '0';

  console.log('[Jira AI] Sheets 가져오기 시도', {
    spreadsheetId, gid,
    hasApiKey: !!googleApiKey,
    hasServiceAccount: !!(googleServiceAccount && googleServiceAccount.client_email)
  });
  const attempts = [];

  // 전략 0: Service Account (사설 시트 + 명시적 권한, 가장 안전)
  if (googleServiceAccount && googleServiceAccount.private_key) {
    try {
      const accessToken = await getGoogleAccessToken(googleServiceAccount);
      const authHeaders = { 'Authorization': `Bearer ${accessToken}` };

      const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}`;
      const metaRes = await fetch(metaUrl, { headers: authHeaders });
      attempts.push({ strategy: 'Service Account metadata', status: metaRes.status });

      if (metaRes.ok) {
        const meta = await safeJson(metaRes, 'Service Account metadata');
        const sheet = meta.sheets?.find(s => String(s.properties.sheetId) === gid)
                      || meta.sheets?.[0];
        if (sheet) {
          const sheetName = sheet.properties.title;
          const valuesUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(sheetName)}`;
          const valuesRes = await fetch(valuesUrl, { headers: authHeaders });
          attempts.push({ strategy: 'Service Account values', status: valuesRes.status });
          if (valuesRes.ok) {
            const data = await safeJson(valuesRes, 'Service Account values');
            const csv = arrayToCsv(data.values || []);
            console.log('[Jira AI] Service Account 성공', { rows: (data.values || []).length, sheet: sheetName });
            return { success: true, text: csv, source: `service_account:${sheetName}`, sheetName };
          }
          const errText = await valuesRes.text().catch(() => '');
          console.warn('[Jira AI] Service Account values 실패', valuesRes.status, errText.slice(0, 300));
          attempts[attempts.length - 1].body = errText.slice(0, 300);
        }
      } else {
        const errText = await metaRes.text().catch(() => '');
        console.warn('[Jira AI] Service Account metadata 실패', metaRes.status, errText.slice(0, 300));
        attempts[attempts.length - 1].body = errText.slice(0, 300);
      }
    } catch (e) {
      console.warn('[Jira AI] Service Account throw', e.message);
      attempts.push({ strategy: 'Service Account', error: e.message });
    }
  }

  // 전략 1: Sheets API + API Key
  if (googleApiKey) {
    try {
      const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?key=${googleApiKey}`;
      const metaRes = await fetch(metaUrl);
      attempts.push({ strategy: 'Sheets API metadata', status: metaRes.status });
      if (metaRes.ok) {
        const meta = await safeJson(metaRes, 'Sheets API metadata');
        const sheet = meta.sheets?.find(s => String(s.properties.sheetId) === gid)
                      || meta.sheets?.[0];
        if (sheet) {
          const sheetName = sheet.properties.title;
          const valuesUrl = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(sheetName)}?key=${googleApiKey}`;
          const valuesRes = await fetch(valuesUrl);
          attempts.push({ strategy: 'Sheets API values', status: valuesRes.status });
          if (valuesRes.ok) {
            const data = await safeJson(valuesRes, 'Sheets API values');
            const csv = arrayToCsv(data.values || []);
            console.log('[Jira AI] Sheets API 성공', { rows: (data.values || []).length, sheet: sheetName });
            return { success: true, text: csv, source: `sheets_api:${sheetName}`, sheetName };
          }
          const errText = await valuesRes.text().catch(() => '');
          console.warn('[Jira AI] Sheets API values 실패', valuesRes.status, errText.slice(0, 200));
        }
      } else {
        const errText = await metaRes.text().catch(() => '');
        console.warn('[Jira AI] Sheets API metadata 실패', metaRes.status, errText.slice(0, 200));
        attempts[attempts.length - 1].body = errText.slice(0, 200);
      }
    } catch (e) {
      console.warn('[Jira AI] Sheets API throw', e.message);
      attempts.push({ strategy: 'Sheets API', error: e.message });
    }
  }

  // 전략 2: CSV export + 사용자 Google 로그인 쿠키
  const csvUrl = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/export?format=csv&gid=${gid}`;
  try {
    const res = await fetch(csvUrl, { credentials: 'include', redirect: 'follow' });
    attempts.push({ strategy: 'CSV export (cookies)', status: res.status, finalUrl: res.url });
    if (res.ok) {
      const text = await res.text();
      const head = text.slice(0, 200);
      // HTML 로그인/권한 페이지 감지
      if (/<!doctype html|<html/i.test(head)) {
        console.warn('[Jira AI] CSV export: HTML 응답 (Google 로그인 또는 권한 없음)', head.slice(0, 100));
        attempts[attempts.length - 1].notCsv = true;
      } else {
        console.log('[Jira AI] CSV export 성공', { bytes: text.length });
        return { success: true, text, source: 'csv_export' };
      }
    }
  } catch (e) {
    console.warn('[Jira AI] CSV export throw', e.message);
    attempts.push({ strategy: 'CSV export', error: e.message });
  }

  console.error('[Jira AI] 모든 Sheets 접근 시도 실패', attempts);

  // 사용자 친화적 안내
  const last = attempts[attempts.length - 1] || {};
  let detail;
  if (last.status === 403 || last.status === 401) {
    detail = `권한 거부 (HTTP ${last.status}). API Key에 시트 접근 권한이 없거나, 시트가 사설입니다.`;
  } else if (last.status === 404) {
    detail = `시트를 찾을 수 없음 (HTTP 404). URL 또는 spreadsheetId를 확인해주세요.`;
  } else if (last.notCsv) {
    detail = `Google 로그인 페이지가 반환됨. 같은 브라우저에서 Google 계정으로 로그인 후 다시 시도해주세요.`;
  } else if (last.error) {
    detail = last.error;
  } else {
    detail = `HTTP ${last.status || '?'}`;
  }

  const saEmail = googleServiceAccount?.client_email;
  const recommendations = [
    saEmail
      ? `① **가장 권장**: 시트를 \`${saEmail}\` 서비스 계정에 뷰어 권한으로 공유하세요 (시트 우측 상단 공유 → 이메일 입력 → 뷰어)`
      : '① **가장 권장**: 옵션에서 Google Service Account JSON을 등록하고, 시트를 해당 서비스 계정 이메일에 공유하세요',
    '② 또는 시트를 "링크가 있는 모든 사용자(보기 권한)"로 공유 → API Key로 접근',
    '③ 또는 같은 Chrome 프로필에서 Google 계정 로그인 + 시트 접근 권한 확인',
    `④ 현재 설정 — Service Account: ${saEmail ? '✓ ' + saEmail : '미설정'} · API Key: ${googleApiKey ? '✓ 설정됨' : '미설정'}`,
  ].join('\n');

  return {
    success: false,
    error: `${detail}\n\n해결 방법:\n${recommendations}`
  };
}

function arrayToCsv(rows) {
  return rows.map(row => (row || []).map(cell => {
    const s = String(cell == null ? '' : cell);
    return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\n');
}

// ─── 인증 헤더 ────────────────────────────────────────────
function authHeaders(email, token) {
  if (email && token) {
    return {
      'Authorization': `Basic ${btoa(`${email}:${token}`)}`,
      'Content-Type': 'application/json'
    };
  }
  return { 'Content-Type': 'application/json' };
}

// ─── Claude API ───────────────────────────────────────────
const CLAUDE_MAX_REQUEST_BYTES = 30 * 1024 * 1024; // Anthropic 한계 32MB, 여유 2MB
const CLAUDE_RETRY_STATUS = new Set([429, 500, 502, 503, 504]);

async function callClaudeAPI({ claudeApiKey, systemPrompt, userMessage, pdfBase64, pdfBase64Prev }) {
  try {
    // 1차 시도: 두 PDF 모두 포함
    const result = await callClaudeWith(claudeApiKey, systemPrompt, userMessage, pdfBase64, pdfBase64Prev);
    if (result.success) return result;

    // 본문 크기 또는 502/503 등으로 실패한 경우, 이전 버전 빼고 재시도
    const shouldDowngrade = pdfBase64Prev && (
      /payload|too large|413/i.test(result.error || '') ||
      /50[0-9]|Bad Gateway|Gateway Timeout/i.test(result.error || '')
    );
    if (shouldDowngrade) {
      console.warn('[Jira AI] Claude API 1차 실패 → 이전 버전 PDF 제외하고 재시도', { firstError: result.error });
      const second = await callClaudeWith(claudeApiKey, systemPrompt, userMessage, pdfBase64, null);
      if (second.success) {
        return { ...second, warning: '이전 버전 비교는 건너뛰었습니다 (요청 크기/게이트웨이 오류 회피).' };
      }
      return second;
    }
    return result;
  } catch (e) {
    return { success: false, error: e.message };
  }
}

async function callClaudeWith(claudeApiKey, systemPrompt, userMessage, pdfBase64, pdfBase64Prev) {
  const content = [];
  if (pdfBase64Prev) content.push({
    type: 'document',
    source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64Prev },
    title: '이전 버전 기획서'
  });
  if (pdfBase64) content.push({
    type: 'document',
    source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 },
    title: '현재 버전 기획서'
  });
  content.push({ type: 'text', text: userMessage });

  const body = JSON.stringify({
    model: 'claude-sonnet-4-20250514',
    max_tokens: 4096,
    system: systemPrompt,
    messages: [{ role: 'user', content }]
  });

  const sizeMB = (body.length / 1024 / 1024).toFixed(2);
  console.log('[Jira AI] Claude API 요청', { sizeMB: sizeMB + 'MB', hasPrev: !!pdfBase64Prev });

  if (body.length > CLAUDE_MAX_REQUEST_BYTES) {
    return {
      success: false,
      error: `요청 크기 ${sizeMB}MB가 Anthropic 한계(32MB)에 근접/초과했습니다. PDF 페이지 수를 줄이거나 이전 버전 비교를 끄세요.`
    };
  }

  // 5xx/429는 일시적 — 지수 백오프로 최대 3회 재시도
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': claudeApiKey,
          'anthropic-version': '2023-06-01',
          // 브라우저(확장 프로그램 포함) 직접 호출 시 Anthropic 정책상 필수.
          // API 키가 클라이언트에 노출됨을 인지했다는 확인 헤더.
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body
      });

      if (res.ok) {
        const data = await safeJson(res, 'Claude API');
        return { success: true, text: data.content.find(c => c.type === 'text')?.text || '' };
      }

      // 본문 한 번만 읽고 재시도 여부 결정
      const text = await res.text().catch(() => '');
      let errMsg = `HTTP ${res.status}`;
      try {
        const j = JSON.parse(text);
        errMsg = j.error?.message || errMsg;
      } catch {
        const snippet = text.slice(0, 120).replace(/\s+/g, ' ').trim();
        errMsg = `${errMsg}${snippet ? ` · ${snippet}` : ''}`;
      }

      if (CLAUDE_RETRY_STATUS.has(res.status) && attempt < 3) {
        const wait = 1000 * Math.pow(2, attempt - 1);  // 1s, 2s
        console.warn(`[Jira AI] Claude API ${res.status} → ${wait}ms 후 재시도 ${attempt + 1}/3`, errMsg);
        lastErr = `Claude API: ${errMsg}`;
        await new Promise(r => setTimeout(r, wait));
        continue;
      }

      return { success: false, error: `Claude API: ${errMsg}` };
    } catch (e) {
      lastErr = `Claude API: ${e.message}`;
      if (attempt < 3) {
        const wait = 1000 * Math.pow(2, attempt - 1);
        console.warn(`[Jira AI] Claude API throw → ${wait}ms 후 재시도 ${attempt + 1}/3`, e.message);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      return { success: false, error: lastErr };
    }
  }
  return { success: false, error: lastErr || 'Claude API: 알 수 없는 오류' };
}

// ─── Jira 이슈 상세 ───────────────────────────────────────
async function getJiraIssueDetail({ jiraDomain, issueKey, jiraEmail, jiraToken }) {
  try {
    if (!jiraDomain || !issueKey) {
      throw new Error(`잘못된 호출 파라미터 (jiraDomain=${jiraDomain}, issueKey=${issueKey})`);
    }
    const fields = 'summary,issuetype,labels,attachment,parent,project,customfield_10014,customfield_10020,fixVersions,status';
    const url = `https://${jiraDomain}/rest/api/3/issue/${issueKey}?fields=${fields}`;
    const res = await fetch(url, {
      credentials: 'include',
      headers: { ...authHeaders(jiraEmail, jiraToken), 'Accept': 'application/json' }
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const snippet = text.slice(0, 120).replace(/\s+/g, ' ').trim();
      throw new Error(`Jira 이슈 조회 HTTP ${res.status}${snippet ? ` · ${snippet}` : ''}`);
    }
    const data = await safeJson(res, 'Jira 이슈 조회');
    return { success: true, data };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ─── Jira Epic 목록 ───────────────────────────────────────
// 2025년: /rest/api/3/search 는 410 GONE으로 폐기됨.
// 신규: POST /rest/api/3/search/jql (body에 jql/fields/nextPageToken)
async function getJiraEpics({ jiraDomain, projectKey, jiraEmail, jiraToken }) {
  try {
    const issues = await searchJiraIssues({
      jiraDomain, jiraEmail, jiraToken,
      jql: `project = ${projectKey} AND issuetype = Epic ORDER BY created DESC`,
      fields: ['summary', 'labels'],
      maxPages: 1,   // Epic은 최대 100개면 충분
      pageSize: 100,
    });
    return { success: true, issues };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// 공통 JQL 검색 헬퍼 — 신 API 사용 + 페이징 처리
async function searchJiraIssues({ jiraDomain, jiraEmail, jiraToken, jql, fields, maxPages = 10, pageSize = 100 }) {
  const url = `https://${jiraDomain}/rest/api/3/search/jql`;
  const headers = { ...authHeaders(jiraEmail, jiraToken), 'Accept': 'application/json' };
  const allIssues = [];
  let nextPageToken = null;
  for (let page = 0; page < maxPages; page++) {
    const body = {
      jql,
      fields: fields || ['summary'],
      maxResults: pageSize,
    };
    if (nextPageToken) body.nextPageToken = nextPageToken;

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const snippet = text.slice(0, 200).replace(/\s+/g, ' ').trim();
      throw new Error(`Jira 검색 HTTP ${res.status}${snippet ? ` · ${snippet}` : ''}`);
    }
    const data = await safeJson(res, 'Jira 검색');
    allIssues.push(...(data.issues || []));
    // isLast=true 또는 nextPageToken 없음 → 종료
    if (data.isLast || !data.nextPageToken) break;
    nextPageToken = data.nextPageToken;
  }
  return allIssues;
}

// ─── Jira 티켓 생성 ───────────────────────────────────────
// Jira Cloud는 두 가지 프로젝트 타입이 있고 Epic 필드가 다름:
// - Team-managed (Next-gen): parent.key (customfield_10011/10014 없음)
// - Company-managed (Classic, 구버전): customfield_10014 (Epic Link), customfield_10011 (Epic Name)
// - Company-managed (Classic, 신버전): parent.key 도 지원
// → 통일적으로 parent.key 먼저 시도, 실패 시 customfield_10014로 폴백
async function createJiraTickets({ jiraDomain, tickets, jiraEmail, jiraToken }) {
  const headers = authHeaders(jiraEmail, jiraToken);
  const results = [];

  // 에픽 자동 생성: parent 기반 (team-managed 호환)
  const epicCache = {};
  const uniqueEpicNames = [...new Set(
    tickets.filter(t => t.epicAutoCreate).map(t => t.epicAutoName)
  )];

  for (const epicName of uniqueEpicNames) {
    const epicKey = await createEpicCompat(jiraDomain, tickets[0].projectKey, epicName, headers);
    if (epicKey) epicCache[epicName] = epicKey;
    else console.warn('[Jira AI] Epic 자동 생성 실패', epicName);
  }

  // 티켓 생성
  for (const ticket of tickets) {
    try {
      const epicKey = ticket.epicAutoCreate
        ? (epicCache[ticket.epicAutoName] || null)
        : (ticket.epicKey || null);

      const created = await createTaskCompat(jiraDomain, ticket, epicKey, headers);
      if (created.success) {
        // 스프린트 매핑 (실패해도 티켓 생성은 성공으로 처리)
        if (ticket.sprintId) {
          try {
            const spRes = await fetch(
              `https://${jiraDomain}/rest/agile/1.0/sprint/${ticket.sprintId}/issue`,
              { method: 'POST', headers, body: JSON.stringify({ issues: [created.key] }) }
            );
            if (!spRes.ok) {
              const t = await spRes.text().catch(() => '');
              console.warn('[Jira AI] 스프린트 매핑 실패', created.key, spRes.status, t.slice(0, 200));
            }
          } catch (e) {
            console.warn('[Jira AI] 스프린트 매핑 throw', created.key, e.message);
          }
        }
        results.push({ success: true, key: created.key, summary: ticket.summary });
      } else {
        results.push({ success: false, summary: ticket.summary, error: created.error });
      }
    } catch (e) {
      results.push({ success: false, summary: ticket.summary, error: e.message });
    }
  }
  return { results };
}

// 에픽 생성: customfield_10011 (Epic Name) 필요한 구버전 company-managed부터 시도
// 실패하면 그 필드 없이 재시도 (team-managed)
async function createEpicCompat(jiraDomain, projectKey, epicName, headers) {
  const baseFields = {
    project: { key: projectKey },
    summary: epicName,
    issuetype: { name: 'Epic' }
  };

  const strategies = [
    { ...baseFields, customfield_10011: epicName }, // 구 company-managed
    baseFields                                       // team-managed / 신 company-managed
  ];

  for (const fields of strategies) {
    try {
      const res = await fetch(`https://${jiraDomain}/rest/api/3/issue`, {
        method: 'POST', headers,
        body: JSON.stringify({ fields })
      });
      if (res.ok) {
        const data = await safeJson(res, 'Epic 자동 생성').catch(() => null);
        if (data?.key) {
          console.log('[Jira AI] Epic 생성 성공', epicName, '→', data.key);
          return data.key;
        }
      } else {
        const t = await res.text().catch(() => '');
        console.warn('[Jira AI] Epic 생성 시도 실패', { status: res.status, body: t.slice(0, 200) });
      }
    } catch (e) {
      console.warn('[Jira AI] Epic 생성 throw', e.message);
    }
  }
  return null;
}

// 티켓 생성: parent.key 먼저 시도 → 실패 시 customfield_10014로 폴백
async function createTaskCompat(jiraDomain, ticket, epicKey, headers) {
  const baseFields = {
    project: { key: ticket.projectKey },
    summary: ticket.summary,
    description: {
      type: 'doc', version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: ticket.description || '' }] }]
    },
    issuetype: { name: 'Task' },
    ...(ticket.fixVersionIds?.length
      ? { fixVersions: ticket.fixVersionIds.map(id => ({ id })) }
      : {}),
  };

  // Epic 연결 전략: parent → customfield_10014 → 연결 없이
  const strategies = epicKey
    ? [
        { label: 'parent.key',          fields: { ...baseFields, parent: { key: epicKey } } },
        { label: 'customfield_10014',   fields: { ...baseFields, customfield_10014: epicKey } },
      ]
    : [
        { label: 'no epic link', fields: baseFields }
      ];

  let lastError = null;
  for (const { label, fields } of strategies) {
    try {
      const res = await fetch(`https://${jiraDomain}/rest/api/3/issue`, {
        method: 'POST', headers,
        body: JSON.stringify({ fields })
      });

      if (res.ok) {
        const data = await safeJson(res, '티켓 생성').catch(e => ({ _parseError: e.message }));
        if (data._parseError) {
          lastError = data._parseError;
          continue;
        }
        console.log('[Jira AI] 티켓 생성 성공', { summary: ticket.summary, key: data.key, epicStrategy: label });
        return { success: true, key: data.key };
      }

      // 에러 본문 파싱 (errors + errorMessages)
      const text = await res.text().catch(() => '');
      let errStr;
      try {
        const j = JSON.parse(text);
        const parts = [];
        if (j.errorMessages?.length) parts.push(...j.errorMessages);
        if (j.errors) parts.push(...Object.entries(j.errors).map(([k, v]) => `${k}: ${v}`));
        errStr = parts.length ? parts.join('; ') : JSON.stringify(j);
      } catch {
        errStr = text.slice(0, 200) || `HTTP ${res.status}`;
      }
      lastError = `[HTTP ${res.status}] [${label}] ${errStr}`;
      console.warn('[Jira AI] 티켓 생성 실패', lastError);

      // parent 관련 에러면 다음 전략(customfield_10014) 시도
      // 그 외 에러(권한, 필수필드 등)는 같은 에러 반복할 가능성 높으므로 중단
      const isParentError = /parent|epic/i.test(errStr);
      if (!isParentError) break;
    } catch (e) {
      lastError = `[${label}] ${e.message}`;
      console.warn('[Jira AI] 티켓 생성 throw', lastError);
    }
  }

  return { success: false, error: lastError || '알 수 없는 오류' };
}

// ─── 제목 기반 AI 그룹 분류 ─────────────────────────────────
// 키워드 매칭 대신 Claude가 제목 의미를 이해해서 적합한 그룹을 선택.
// 사용자 입장: titleKeywords를 일일이 관리할 필요 없음.
async function classifyByTitle({ claudeApiKey, title, groups }) {
  if (!title || !groups || groups.length === 0) {
    return { success: true, groupIds: [] };
  }
  const groupList = groups.map(g =>
    `- ${g.id}: ${g.name}${g.description ? ' — ' + g.description : ''}`
  ).join('\n');

  const systemPrompt = `당신은 Jira 이슈 제목을 분석하여 어떤 직무 그룹이 담당해야 할지 판단하는 분류기입니다.
제목의 의미와 문맥을 정확히 파악하세요. 키워드 우연 일치가 아니라 실제 작업의 주체를 식별하세요.

판단 원칙:
- "관리자 X" 형태 → ADMIN 작업 (X는 어떤 단어든)
- "서비스 웹/앱 X" 형태 → WEB 또는 APP 작업
- "미들웨어/MW X" → MW 작업
- "[기획]" 같은 접두사는 분류용 라벨이므로 무시
- 명확한 1개 그룹이 있으면 1개만, 명확히 둘 다 해당하는 경우만 2개

응답은 JSON 배열로만 (예: ["ADMIN"], ["WEB","APP"]). 다른 텍스트 절대 금지.`;

  const userMessage = `다음 제목에 가장 적합한 직무 그룹 ID를 선택하세요:

제목: "${title}"

가능한 그룹:
${groupList}

응답 (JSON 배열만, 그룹 ID 1-2개):`;

  console.log('[Jira AI] AI 제목 분류 요청', { title, candidates: groups.map(g => g.id) });

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': claudeApiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 100,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }]
      })
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return { success: false, error: `분류 API HTTP ${res.status}: ${errText.slice(0, 200)}`, groupIds: [] };
    }
    const data = await res.json();
    const text = data.content?.find(c => c.type === 'text')?.text || '[]';
    // 코드블록 제거 + JSON 파싱
    const cleaned = text.replace(/```json\n?|\n?```/g, '').trim();
    let ids;
    try {
      ids = JSON.parse(cleaned);
    } catch {
      // 응답이 ["ADMIN"]가 아니라 ADMIN 같은 단일 문자열일 수 있음
      const match = cleaned.match(/[A-Za-z가-힣_-]+/);
      ids = match ? [match[0]] : [];
    }
    if (!Array.isArray(ids)) ids = [];
    // 실제 존재하는 group ID만 통과
    const validIds = ids.filter(id => groups.some(g => g.id === id));
    console.log('[Jira AI] AI 제목 분류 결과', { title, ids, validIds });
    return { success: true, groupIds: validIds };
  } catch (e) {
    return { success: false, error: e.message, groupIds: [] };
  }
}

// ─── Jira Release 조회 ──────────────────────────────────────
async function getJiraRelease({ jiraDomain, versionId, jiraEmail, jiraToken }) {
  try {
    const url = `https://${jiraDomain}/rest/api/3/version/${versionId}`;
    const res = await fetch(url, {
      credentials: 'include',
      headers: { ...authHeaders(jiraEmail, jiraToken), 'Accept': 'application/json' }
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`Release 조회 HTTP ${res.status}${t ? ' · ' + t.slice(0, 150) : ''}`);
    }
    const data = await safeJson(res, 'Jira Release 조회');
    return { success: true, version: data };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ─── Jira Release에 속한 이슈 전체 조회 ────────────────────
// 신 API /rest/api/3/search/jql 사용 (구 /search는 2025년 410 GONE 처리됨)
async function getJiraReleaseIssues({ jiraDomain, versionId, jiraEmail, jiraToken }) {
  try {
    const issues = await searchJiraIssues({
      jiraDomain, jiraEmail, jiraToken,
      jql: `fixVersion = ${versionId} ORDER BY issuetype, key`,
      fields: ['summary', 'issuetype', 'status', 'assignee', 'priority', 'parent'],
      maxPages: 20,  // 최대 2000건 (100 × 20)
      pageSize: 100,
    });
    return { success: true, issues, total: issues.length };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// ─── Confluence 페이지 생성 ────────────────────────────────
// Confluence Cloud REST API v1 사용 (/wiki/rest/api/content).
// v2는 spaceId가 필요해서 추가 조회가 필요하지만, v1은 space key를 그대로 사용 가능.
// ─── 동일 제목 페이지 존재 여부 확인 (미리보기 단계에서 호출) ──
async function checkConfluencePage({
  jiraDomain, confluenceDomain, confluenceSpaceKey, title, jiraEmail, jiraToken
}) {
  try {
    if (!confluenceSpaceKey) throw new Error('Confluence Space Key 미설정');
    const domain = confluenceDomain || jiraDomain;
    const existing = await findConfluencePageByTitle({ domain, spaceKey: confluenceSpaceKey, title, jiraEmail, jiraToken });
    if (existing) {
      return {
        success: true,
        exists: true,
        pageId: existing.id,
        currentVersion: existing.version?.number || 1,
        pageUrl: buildConfluencePageUrl(domain, confluenceSpaceKey, existing),
      };
    }
    return { success: true, exists: false };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// 제목으로 페이지 검색. 일치하는 페이지 객체(없으면 null) 반환.
async function findConfluencePageByTitle({ domain, spaceKey, title, jiraEmail, jiraToken }) {
  const url = `https://${domain}/wiki/rest/api/content?spaceKey=${encodeURIComponent(spaceKey)}&title=${encodeURIComponent(title)}&expand=version,space&limit=5`;
  const res = await fetch(url, {
    credentials: 'include',
    headers: { ...authHeaders(jiraEmail, jiraToken), 'Accept': 'application/json' }
  });
  if (!res.ok) {
    console.warn('[Jira AI] Confluence 페이지 검색 실패', res.status);
    return null;
  }
  const data = await safeJson(res, 'Confluence 페이지 검색');
  if (!data.results || data.results.length === 0) return null;
  // 완전히 동일한 제목만 매칭 (Confluence 검색은 부분 매칭일 수 있음)
  return data.results.find(p => p.title === title) || data.results[0];
}

function buildConfluencePageUrl(domain, spaceKey, pageData) {
  if (pageData._links?.base && pageData._links?.webui) {
    return pageData._links.base + pageData._links.webui;
  }
  return `https://${domain}/wiki/spaces/${spaceKey}/pages/${pageData.id}`;
}

async function createConfluencePage({
  jiraDomain, confluenceDomain, confluenceSpaceKey, confluenceParentId,
  title, storageHtml, jiraEmail, jiraToken
}) {
  try {
    if (!confluenceSpaceKey) throw new Error('Confluence Space Key가 설정되지 않았습니다 (옵션 페이지에서 설정).');
    const domain = confluenceDomain || jiraDomain;
    if (!domain) throw new Error('Confluence 도메인을 확인할 수 없음.');

    // 1. 동일 제목 페이지 존재 확인 → 있으면 업데이트, 없으면 신규 생성
    const existing = await findConfluencePageByTitle({ domain, spaceKey: confluenceSpaceKey, title, jiraEmail, jiraToken });

    if (existing) {
      // ─── 기존 페이지 업데이트 (PUT) ───
      const newVersion = (existing.version?.number || 1) + 1;
      const updateBody = {
        id: existing.id,
        type: 'page',
        title,
        space: { key: confluenceSpaceKey },
        body: {
          storage: { value: storageHtml, representation: 'storage' }
        },
        version: { number: newVersion }
      };
      if (confluenceParentId) {
        updateBody.ancestors = [{ id: String(confluenceParentId) }];
      }

      const updateUrl = `https://${domain}/wiki/rest/api/content/${existing.id}`;
      console.log('[Jira AI] Confluence 페이지 업데이트 요청', { url: updateUrl, title, version: `${existing.version?.number} → ${newVersion}` });

      const res = await fetch(updateUrl, {
        method: 'PUT',
        credentials: 'include',
        headers: { ...authHeaders(jiraEmail, jiraToken), 'Accept': 'application/json' },
        body: JSON.stringify(updateBody)
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let errMsg = `HTTP ${res.status}`;
        try { errMsg = JSON.parse(text).message || errMsg; }
        catch { errMsg = `${errMsg} · ${text.slice(0, 200)}`; }
        throw new Error(`Confluence 페이지 업데이트 실패: ${errMsg}`);
      }
      const data = await safeJson(res, 'Confluence 페이지 업데이트');
      const pageUrl = buildConfluencePageUrl(domain, confluenceSpaceKey, data);
      console.log('[Jira AI] Confluence 페이지 업데이트 성공', { id: data.id, version: data.version?.number, url: pageUrl });
      return {
        success: true,
        pageId: data.id,
        pageUrl,
        title: data.title,
        isUpdate: true,
        oldVersion: existing.version?.number,
        newVersion: data.version?.number,
      };
    }

    // ─── 신규 페이지 생성 (POST) ───
    const body = {
      type: 'page',
      title,
      space: { key: confluenceSpaceKey },
      body: {
        storage: { value: storageHtml, representation: 'storage' }
      }
    };
    if (confluenceParentId) {
      body.ancestors = [{ id: String(confluenceParentId) }];
    }

    const url = `https://${domain}/wiki/rest/api/content`;
    console.log('[Jira AI] Confluence 페이지 생성 요청', { url, title, space: confluenceSpaceKey, parent: confluenceParentId || '(루트)' });

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: { ...authHeaders(jiraEmail, jiraToken), 'Accept': 'application/json' },
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errMsg = `HTTP ${res.status}`;
      try { errMsg = JSON.parse(text).message || errMsg; }
      catch { errMsg = `${errMsg} · ${text.slice(0, 200)}`; }
      throw new Error(`Confluence 페이지 생성 실패: ${errMsg}`);
    }

    const data = await safeJson(res, 'Confluence 페이지 생성');
    const pageUrl = buildConfluencePageUrl(domain, confluenceSpaceKey, data);
    console.log('[Jira AI] Confluence 페이지 생성 성공', { id: data.id, url: pageUrl });
    return { success: true, pageId: data.id, pageUrl, title: data.title, isUpdate: false };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
