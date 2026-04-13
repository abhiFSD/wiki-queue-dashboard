# Wiki Queue Dashboard

A self-building knowledge wiki pipeline powered by local LLMs. Queue topics via a web UI or API, and a 3-stage pipeline generates Obsidian-compatible Markdown pages with bidirectional backlinks.

## How It Works

The pipeline processes each topic through three stages:

1. **Retrieve** — Scans your existing wiki for related pages using keyword matching. No LLM call needed, runs instantly.
2. **Generate** — Sends the topic + retrieved context to your local LLM (via llama.cpp HTTP API). The model writes a structured Markdown page with frontmatter, key facts, and `[[backlinks]]` to related concepts.
3. **Back-propagate** — Asks the LLM which existing pages should link back to the new page. Updates those pages automatically, creating a bidirectional link graph.

The result is a growing, interconnected knowledge wiki that builds itself — compatible with Obsidian's graph view.

## Setup

### Requirements

- **Node.js** (v18+)
- **llama.cpp** running with HTTP server enabled (`--port 8080`)
- Any LLM model (tested with Gemma 4, works with others)

### Install & Run

```bash
git clone https://github.com/abhiFSD/wiki-queue-dashboard.git
cd wiki-queue-dashboard
npm install
```

Edit `wiki-queue-server.js` to set your paths:

```javascript
const WIKI_DIR = '/path/to/your/knowledge';    // where wiki pages are stored
const QUEUE_FILE = '/path/to/wiki-queue.json';  // queue state file
const LLAMA_URL = 'http://localhost:8080/completion'; // llama.cpp endpoint
```

Start the server:

```bash
npm start
# Dashboard available at http://localhost:3333
```

### Starting llama.cpp

```bash
./llama-server -m your-model.gguf --port 8080 -ngl 99
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/` | Web dashboard UI |
| `GET` | `/events` | SSE stream for real-time updates |
| `GET` | `/queue` | Get current queue state |
| `POST` | `/add` | Add topics — `{"topics": ["Topic 1", "Topic 2"]}` |
| `DELETE` | `/task/:id` | Remove a task from the queue |
| `POST` | `/clear-done` | Remove all completed tasks |
| `POST` | `/reset-stuck` | Reset tasks stuck in processing state |
| `POST` | `/reprocess-done` | Re-queue completed tasks for regeneration |

## llama.cpp Monitor

The `llama-dashboard/` folder contains a real-time monitoring dashboard for llama.cpp servers:

- **`monitor.html`** — Single-file dashboard showing generation speed, active slots, token counts, and completed requests. Open directly in a browser and point it at your llama.cpp server via URL params.
- **`hw-metrics.py`** — Optional Python sidecar that exposes GPU/CPU/RAM/disk metrics via HTTP. The monitor dashboard can display these alongside LLM stats.

### Monitor Usage

Open `monitor.html` in a browser. Configure via URL parameters:

```
monitor.html?server=http://localhost:8080&hw=http://localhost:8083&slots=4
```

| Parameter | Default | Description |
|-----------|---------|-------------|
| `server` | Page origin | llama.cpp server URL |
| `hw` | (disabled) | hw-metrics sidecar URL |
| `slots` | Auto-detect | Number of inference slots |
| `poll` | 1000 | Poll interval in ms |

### Running hw-metrics

```bash
pip install flask psutil
python3 llama-dashboard/hw-metrics.py --port 8083
```

## Wiki Page Format

Generated pages follow this structure:

```markdown
---
created: 2025-01-15
updated: 2025-01-15
tags: [concept]
---
# Topic Name

Summary paragraph.

## Key Facts
- Fact with [[backlink-to-related-concept]]

## How It Works
Technical explanation.

## Why It Matters
Practical importance.

## Related
- [[related-concept]] — brief description
```

## License

MIT
