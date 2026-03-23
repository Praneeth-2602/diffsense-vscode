// extension.js — Local LLM Reviewer VS Code Extension
const vscode = require('vscode');
const { execSync, exec } = require('child_process');
const https = require('https');
const http = require('http');

let panelProvider = null;

function activate(context) {
  console.log('Local LLM Reviewer activated');

  panelProvider = new ReviewerPanelProvider(context.extensionUri, context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('llmReviewer.panel', panelProvider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('localReviewer.reviewDiff', () => reviewLocalDiff()),
    vscode.commands.registerCommand('localReviewer.fetchPRs', () => fetchGitHubPRs()),
    vscode.commands.registerCommand('localReviewer.openPanel', () => {
      vscode.commands.executeCommand('llmReviewer.panel.focus');
    }),
    vscode.commands.registerCommand('localReviewer.configure', () => {
      vscode.commands.executeCommand('workbench.action.openSettings', 'localReviewer');
    })
  );
}

// ─── Git Diff ────────────────────────────────────────────────────────────────

async function getLocalDiff(type = 'staged') {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
  if (!workspaceFolder) throw new Error('No workspace folder open');

  const cmd = type === 'staged'
    ? 'git diff --cached'
    : 'git diff HEAD';

  try {
    const diff = execSync(cmd, { cwd: workspaceFolder, encoding: 'utf8', maxBuffer: 1024 * 1024 * 10 });
    if (!diff.trim()) throw new Error(`No ${type} changes found. Stage some files first (git add).`);
    return diff;
  } catch (e) {
    if (e.message.includes('No staged')) throw e;
    throw new Error(`Git error: ${e.message}`);
  }
}

async function detectGitHubRepo() {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
  if (!workspaceFolder) return null;
  try {
    const remote = execSync('git remote get-url origin', { cwd: workspaceFolder, encoding: 'utf8' }).trim();
    const match = remote.match(/github\.com[:/](.+?)(\.git)?$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

// ─── LLM Client ──────────────────────────────────────────────────────────────

function getConfig() {
  const cfg = vscode.workspace.getConfiguration('localReviewer');
  return {
    backend: cfg.get('backend', 'ollama'),
    ollamaUrl: cfg.get('ollamaUrl', 'http://localhost:11434'),
    lmStudioUrl: cfg.get('lmStudioUrl', 'http://localhost:1234'),
    model: cfg.get('model', 'mistral'),
    githubToken: cfg.get('githubToken', ''),
    githubRepo: cfg.get('githubRepo', ''),
    reviewFocus: cfg.get('reviewFocus', ['bugs', 'security', 'style', 'performance'])
  };
}

async function streamFromLLM(prompt, onChunk, onDone, onError) {
  const cfg = getConfig();

  if (cfg.backend === 'ollama') {
    await streamOllama(cfg.ollamaUrl, cfg.model, prompt, onChunk, onDone, onError);
  } else {
    // OpenAI-compatible (LM Studio + others)
    const baseUrl = cfg.backend === 'lmstudio' ? cfg.lmStudioUrl : cfg.ollamaUrl;
    await streamOpenAICompat(baseUrl, cfg.model, prompt, onChunk, onDone, onError);
  }
}

function streamOllama(baseUrl, model, prompt, onChunk, onDone, onError) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/generate', baseUrl);
    const body = JSON.stringify({ model, prompt, stream: true });
    const lib = url.protocol === 'https:' ? https : http;

    const req = lib.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      res.on('data', (chunk) => {
        const lines = chunk.toString().split('\n').filter(Boolean);
        for (const line of lines) {
          try {
            const json = JSON.parse(line);
            if (json.response) onChunk(json.response);
            if (json.done) { onDone(); resolve(); }
          } catch {}
        }
      });
      res.on('end', () => { onDone(); resolve(); });
      res.on('error', (e) => { onError(e.message); reject(e); });
    });

    req.on('error', (e) => {
      onError(`Cannot connect to Ollama at ${baseUrl}. Is Ollama running? Try: ollama serve`);
      reject(e);
    });
    req.write(body);
    req.end();
  });
}

function streamOpenAICompat(baseUrl, model, prompt, onChunk, onDone, onError) {
  return new Promise((resolve, reject) => {
    const url = new URL('/v1/chat/completions', baseUrl);
    const body = JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'user', content: prompt }]
    });
    const lib = url.protocol === 'https:' ? https : http;

    const req = lib.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      res.on('data', (chunk) => {
        const lines = chunk.toString().split('\n').filter(l => l.startsWith('data: '));
        for (const line of lines) {
          const data = line.slice(6);
          if (data === '[DONE]') { onDone(); resolve(); return; }
          try {
            const json = JSON.parse(data);
            const text = json.choices?.[0]?.delta?.content;
            if (text) onChunk(text);
          } catch {}
        }
      });
      res.on('end', () => { onDone(); resolve(); });
      res.on('error', (e) => { onError(e.message); reject(e); });
    });

    req.on('error', (e) => {
      onError(`Cannot connect to LLM backend at ${baseUrl}.`);
      reject(e);
    });
    req.write(body);
    req.end();
  });
}

// ─── Review Prompt Builder ────────────────────────────────────────────────────

function buildReviewPrompt(diff, focus, context = '') {
  const focusStr = focus.join(', ');
  return `You are an expert code reviewer. Analyze the following code diff and provide a structured review.

Focus areas: ${focusStr}
${context ? `Context: ${context}` : ''}

Format your review as:
## Summary
(1-2 sentence overview)

## Issues Found
For each issue use:
**[SEVERITY]** \`file:line\` — Description and suggestion
Severities: CRITICAL / WARNING / SUGGESTION / PRAISE

## Overall Assessment
(Short verdict and recommended action)

---
DIFF TO REVIEW:
\`\`\`diff
${diff.slice(0, 12000)}
\`\`\`
`;
}

// ─── Local Diff Review ────────────────────────────────────────────────────────

async function reviewLocalDiff() {
  const diffType = await vscode.window.showQuickPick(
    [
      { label: '$(diff) Staged changes', value: 'staged' },
      { label: '$(git-commit) All uncommitted changes', value: 'working' }
    ],
    { placeHolder: 'Which diff to review?' }
  );
  if (!diffType) return;

  try {
    const diff = await getLocalDiff(diffType.value);
    const cfg = getConfig();
    const prompt = buildReviewPrompt(diff, cfg.reviewFocus);

    panelProvider?.startReview({ type: 'diff', label: `Local ${diffType.value} diff`, prompt });
  } catch (e) {
    vscode.window.showErrorMessage(e.message);
  }
}

// ─── GitHub PR Fetching ───────────────────────────────────────────────────────

async function fetchGitHubPRs() {
  const cfg = getConfig();
  if (!cfg.githubToken) {
    const go = await vscode.window.showErrorMessage(
      'GitHub token not configured. Set localReviewer.githubToken in settings.',
      'Open Settings'
    );
    if (go) vscode.commands.executeCommand('localReviewer.configure');
    return;
  }

  let repo = cfg.githubRepo || await detectGitHubRepo();
  if (!repo) {
    repo = await vscode.window.showInputBox({ prompt: 'Enter GitHub repo (owner/repo):' });
    if (!repo) return;
  }

  panelProvider?.setStatus('Fetching PRs from GitHub...');

  fetchJSON(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=20`, cfg.githubToken)
    .then(async (prs) => {
      if (!prs.length) {
        vscode.window.showInformationMessage('No open PRs found.');
        panelProvider?.setStatus('');
        return;
      }

      const items = prs.map(pr => ({
        label: `#${pr.number} ${pr.title}`,
        description: `by ${pr.user.login}`,
        value: pr
      }));

      const selected = await vscode.window.showQuickPick(items, { placeHolder: 'Select a PR to review' });
      if (!selected) { panelProvider?.setStatus(''); return; }

      const pr = selected.value;
      panelProvider?.setStatus(`Fetching diff for PR #${pr.number}...`);

      const diff = await fetchText(pr.diff_url, cfg.githubToken);
      const cfg2 = getConfig();
      const prompt = buildReviewPrompt(diff, cfg2.reviewFocus, `PR #${pr.number}: ${pr.title}\n${pr.body || ''}`);

      panelProvider?.startReview({ type: 'pr', label: `PR #${pr.number}: ${pr.title}`, prompt });
    })
    .catch(e => {
      vscode.window.showErrorMessage(`GitHub error: ${e.message}`);
      panelProvider?.setStatus('');
    });
}

function fetchJSON(url, token) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'Authorization': `token ${token}`,
        'User-Agent': 'local-llm-reviewer-vscode',
        'Accept': 'application/vnd.github.v3+json'
      }
    };
    https.get(url, opts, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { reject(new Error('Invalid JSON from GitHub')); }
      });
    }).on('error', reject);
  });
}

function fetchText(url, token) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'Authorization': `token ${token}`,
        'User-Agent': 'local-llm-reviewer-vscode',
        'Accept': 'application/vnd.github.v3.diff'
      }
    };
    https.get(url, opts, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

// ─── Webview Panel Provider ───────────────────────────────────────────────────

class ReviewerPanelProvider {
  constructor(extensionUri, context) {
    this._extensionUri = extensionUri;
    this._context = context;
    this._view = null;
  }

  resolveWebviewView(webviewView) {
    this._view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = getPanelHTML();

    webviewView.webview.onDidReceiveMessage(async (msg) => {
      switch (msg.command) {
        case 'reviewDiff': await reviewLocalDiff(); break;
        case 'fetchPRs': await fetchGitHubPRs(); break;
        case 'configure': vscode.commands.executeCommand('localReviewer.configure'); break;
        case 'cancelReview': this._abortController?.abort(); break;
        case 'copyReview':
          vscode.env.clipboard.writeText(msg.text);
          vscode.window.showInformationMessage('Review copied to clipboard!');
          break;
      }
    });
  }

  setStatus(msg) {
    this._view?.webview.postMessage({ command: 'setStatus', text: msg });
  }

  startReview({ type, label, prompt }) {
    if (!this._view) return;
    this._view.webview.postMessage({ command: 'reviewStart', label });
    this._abortController = { aborted: false, abort() { this.aborted = true; } };
    const ctrl = this._abortController;

    streamFromLLM(
      prompt,
      (chunk) => {
        if (ctrl.aborted) return;
        this._view?.webview.postMessage({ command: 'reviewChunk', text: chunk });
      },
      () => {
        if (ctrl.aborted) return;
        this._view?.webview.postMessage({ command: 'reviewDone' });
      },
      (err) => {
        this._view?.webview.postMessage({ command: 'reviewError', text: err });
      }
    );
  }
}

// ─── Webview HTML ─────────────────────────────────────────────────────────────

function getPanelHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LLM Reviewer</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    padding: 12px;
    height: 100vh;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  h2 { font-size: 13px; font-weight: 600; opacity: 0.7; letter-spacing: 0.05em; text-transform: uppercase; }
  .btn {
    display: flex; align-items: center; gap: 6px;
    padding: 6px 10px;
    background: var(--vscode-button-background);
    color: var(--vscode-button-foreground);
    border: none; border-radius: 4px;
    cursor: pointer; font-size: 12px; width: 100%;
    transition: opacity 0.15s;
  }
  .btn:hover { opacity: 0.85; }
  .btn.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  .btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .status { font-size: 11px; color: var(--vscode-descriptionForeground); min-height: 16px; }
  .review-output {
    flex: 1; overflow-y: auto;
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-panel-border);
    border-radius: 4px;
    padding: 10px;
    font-family: var(--vscode-editor-font-family);
    font-size: 12px;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
    min-height: 120px;
  }
  .review-output .placeholder { color: var(--vscode-descriptionForeground); font-style: italic; font-family: var(--vscode-font-family); }
  .label { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 2px; }
  .actions { display: flex; gap: 6px; }
  .actions .btn { width: auto; flex: 1; }
  .cursor { display: inline-block; width: 2px; height: 12px; background: currentColor; animation: blink 0.8s steps(1) infinite; vertical-align: text-bottom; margin-left: 1px; }
  @keyframes blink { 50% { opacity: 0; } }
  .severity-CRITICAL { color: #f48771; font-weight: bold; }
  .severity-WARNING { color: #cca700; }
  .severity-SUGGESTION { color: #75beff; }
  .severity-PRAISE { color: #89d185; }
</style>
</head>
<body>
<h2>🔍 LLM Reviewer</h2>

<button class="btn" id="btnDiff" onclick="send('reviewDiff')">
  <span>⊕</span> Review Local Diff
</button>
<button class="btn secondary" id="btnPR" onclick="send('fetchPRs')">
  <span>⊙</span> Fetch GitHub PRs
</button>

<div class="status" id="status"></div>

<div class="label" id="reviewLabel"></div>
<div class="review-output" id="output">
  <span class="placeholder">Review output will appear here...</span>
</div>

<div class="actions">
  <button class="btn secondary" id="btnCancel" onclick="send('cancelReview')" disabled>✕ Cancel</button>
  <button class="btn secondary" id="btnCopy" onclick="copyReview()" disabled>⎘ Copy</button>
  <button class="btn secondary" onclick="send('configure')">⚙ Config</button>
</div>

<script>
  const vscode = acquireVsCodeApi();
  let reviewing = false;
  let fullText = '';
  let cursor = null;

  function send(command, extra) {
    vscode.postMessage({ command, ...extra });
  }

  function setReviewing(on) {
    reviewing = on;
    document.getElementById('btnDiff').disabled = on;
    document.getElementById('btnPR').disabled = on;
    document.getElementById('btnCancel').disabled = !on;
    document.getElementById('btnCopy').disabled = on;
  }

  function copyReview() {
    send('copyReview', { text: fullText });
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    const out = document.getElementById('output');

    switch (msg.command) {
      case 'setStatus':
        document.getElementById('status').textContent = msg.text;
        break;

      case 'reviewStart':
        fullText = '';
        document.getElementById('reviewLabel').textContent = msg.label;
        out.innerHTML = '';
        cursor = document.createElement('span');
        cursor.className = 'cursor';
        out.appendChild(cursor);
        setReviewing(true);
        document.getElementById('status').textContent = 'Generating review...';
        break;

      case 'reviewChunk':
        fullText += msg.text;
        if (cursor) cursor.remove();
        out.textContent = fullText;
        out.appendChild(cursor);
        out.scrollTop = out.scrollHeight;
        break;

      case 'reviewDone':
        if (cursor) cursor.remove();
        setReviewing(false);
        document.getElementById('btnCopy').disabled = false;
        document.getElementById('status').textContent = 'Review complete ✓';
        setTimeout(() => document.getElementById('status').textContent = '', 3000);
        break;

      case 'reviewError':
        if (cursor) cursor.remove();
        out.textContent = '⚠ Error: ' + msg.text;
        setReviewing(false);
        document.getElementById('status').textContent = '';
        break;
    }
  });
<\/script>
</body>
</html>`;
}

function deactivate() {}
module.exports = { activate, deactivate };
