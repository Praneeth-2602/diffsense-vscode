# Local LLM Code Reviewer

A privacy-first VS Code extension for reviewing GitHub PRs and local diffs using **local LLMs** — your code never leaves your machine.

---

## Features

- **Review local diffs** — staged changes or all uncommitted changes
- **Fetch & review GitHub PRs** — pick any open PR and get a full review
- **Local LLM streaming** — works with Ollama (Mistral, LLaMA, CodeLlama, etc.) or LM Studio
- **Configurable focus** — bugs, security, style, performance
- **Sidebar panel** — persistent review panel in the VS Code activity bar

---

## Quick Start

### 1. Install Ollama

```bash
# macOS / Linux
curl -fsSL https://ollama.com/install.sh | sh

# Pull a model (Mistral recommended for code review)
ollama pull mistral
# or try codellama for more code-aware reviews
ollama pull codellama
```

### 2. Install the Extension

```bash
# In this folder:
npm install
npx vsce package
# Then install the .vsix:
code --install-extension local-llm-reviewer-0.1.0.vsix
```

### 3. Configure

Open VS Code settings (`Ctrl+,`) and search `localReviewer`:

| Setting | Default | Description |
|---|---|---|
| `localReviewer.backend` | `ollama` | `ollama`, `lmstudio`, or `openai-compatible` |
| `localReviewer.model` | `mistral` | Model name (e.g. `mistral`, `codellama`, `llama3`) |
| `localReviewer.ollamaUrl` | `http://localhost:11434` | Ollama server URL |
| `localReviewer.githubToken` | _(blank)_ | GitHub PAT for PR fetching |
| `localReviewer.reviewFocus` | `["bugs","security","style","performance"]` | What to focus on |

### 4. Use It

- Click the **beaker icon** in the activity bar to open the panel
- Click **Review Local Diff** to review staged or uncommitted changes
- Click **Fetch GitHub PRs** to pick and review an open PR

---

## GitHub Token Setup

For PR fetching, create a token at https://github.com/settings/tokens with `repo` scope (read-only is fine).

---

## Supported Backends

| Backend | Setup |
|---|---|
| **Ollama** (recommended) | `ollama serve` + `ollama pull mistral` |
| **LM Studio** | Start Local Server in LM Studio app |
| **Any OpenAI-compatible** | Point `ollamaUrl` at your endpoint |

---

## Recommended Models for Code Review

| Model | Best for |
|---|---|
| `mistral` | General code review, fast |
| `codellama` | Deep code analysis |
| `llama3` | Nuanced suggestions |
| `deepseek-coder` | Complex logic review |

---

## Privacy

All inference runs locally. No code is ever sent to external servers. GitHub API calls are made directly from your machine using your own token.
