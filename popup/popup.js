document.addEventListener('DOMContentLoaded', async () => {
  const data = await chrome.storage.sync.get({ claudeApiKey: '', jiraDomain: '' });

  const claudeDot = document.getElementById('claude-dot');
  const claudeText = document.getElementById('claude-status-text');
  const jiraDot = document.getElementById('jira-dot');
  const jiraText = document.getElementById('jira-status-text');

  if (data.claudeApiKey) {
    claudeDot.className = 'dot ok';
    claudeText.textContent = 'Claude API 연결됨';
  } else {
    claudeDot.className = 'dot warn';
    claudeText.textContent = 'Claude API 미설정';
  }

  if (data.jiraDomain) {
    jiraDot.className = 'dot ok';
    jiraText.textContent = data.jiraDomain;
  } else {
    jiraDot.className = 'dot warn';
    jiraText.textContent = 'Jira 도메인 미설정';
  }

  document.getElementById('open-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
});
