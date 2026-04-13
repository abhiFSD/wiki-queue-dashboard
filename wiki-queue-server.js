const http = require('http');
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());

const WIKI_DIR = '/home/abhishek-pc/.claude-agents/knowledge';
const QUEUE_FILE = '/home/abhishek-pc/tom-bot/wiki-queue.json';
const LLAMA_URL = 'http://localhost:8080/completion';
const TODAY = new Date().toISOString().split('T')[0];
const PORT = 3333;

// ── Queue state ──────────────────────────────────────────────
function loadQueue() {
  if (!fs.existsSync(QUEUE_FILE)) return { tasks: [] };
  try { return JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')); }
  catch { return { tasks: [] }; }
}
function saveQueue(q) { fs.writeFileSync(QUEUE_FILE, JSON.stringify(q, null, 2)); }

let queue = loadQueue();
let processing = false;
let sseClients = [];

// ── SSE broadcast ────────────────────────────────────────────
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(res => res.write(msg));
}

// ── Llama API ────────────────────────────────────────────────
function llamaGenerate(systemPrompt, userPrompt, maxTokens = 900) {
  const HARD_TIMEOUT = 180000; // 3 min wall-clock
  const inner = new Promise((resolve, reject) => {
    const prompt = `<bos><|turn>system\n${systemPrompt}<turn|>\n<|turn>user\n${userPrompt}<turn|>\n<|turn>model\n<|channel>thought\n<channel|>`;
    const body = JSON.stringify({ prompt, n_predict: maxTokens, temperature: 0.5, stop: ['<turn|>', '<|turn>'] });
    const req = http.request(LLAMA_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data).content || ''); }
        catch (e) { reject(new Error('Parse error: ' + data.slice(0, 100))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(150000, () => { req.destroy(); reject(new Error('Request timeout')); });
    req.write(body);
    req.end();
  });
  const timer = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Hard timeout 3min')), HARD_TIMEOUT));
  return Promise.race([inner, timer]);
}

// ── Generate slug from topic ──────────────────────────────────
function toSlug(topic) {
  return topic.toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 60);
}

// ── Stage 1: Retrieve relevant pages (no LLM) ────────────────
function findRelatedPages(topic, excludeSlug) {
  const conceptsDir = path.join(WIKI_DIR, 'concepts');
  if (!fs.existsSync(conceptsDir)) return [];

  // Extract keywords from topic (words > 3 chars)
  const keywords = topic.toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3);

  if (!keywords.length) return [];

  const files = fs.readdirSync(conceptsDir).filter(f => f.endsWith('.md'));
  const scored = [];

  for (const file of files) {
    const slug = file.replace('.md', '');
    if (slug === excludeSlug) continue;

    const filePath = path.join(conceptsDir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const haystack = (slug + ' ' + content).toLowerCase();

    let score = 0;
    for (const kw of keywords) {
      const matches = (haystack.match(new RegExp(kw, 'g')) || []).length;
      score += matches;
    }

    if (score > 0) scored.push({ slug, content, score, file });
  }

  // Return top 5 by relevance score
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ slug, content, file }) => ({ slug, content, file }));
}

// ── Stage 3: Back-propagate links to related pages ───────────
async function backPropagate(newSlug, newTopic, contextPages) {
  if (!contextPages.length) return;

  // Ask Gemma which pages should link back — one efficient batch call
  const pageList = contextPages.map(p => `- ${p.slug}`).join('\n');
  const verdict = await llamaGenerate(
    `You are a wiki editor. Given a list of existing wiki page slugs, decide which ones should link to a new page.
Reply with ONLY the slugs that should add a backlink, one per line. If none should, reply NONE.
Do not explain. Do not add any other text.`,
    `New page: [[${newSlug}]] — topic: "${newTopic}"\n\nExisting pages to evaluate:\n${pageList}`,
    200
  );

  const approved = verdict.trim().split('\n')
    .map(l => l.trim().replace(/^-\s*/, ''))
    .filter(l => l && l !== 'NONE' && contextPages.find(p => p.slug === l));

  for (const slug of approved) {
    const page = contextPages.find(p => p.slug === slug);
    if (!page) continue;

    const filePath = path.join(WIKI_DIR, 'concepts', page.file);
    let content = fs.readFileSync(filePath, 'utf8');

    // Don't add if link already exists
    if (content.includes(`[[${newSlug}]]`)) continue;

    // Append to Related section if it exists, otherwise append at end
    const relatedLine = `- [[${newSlug}]] — ${newTopic}`;
    if (content.includes('## Related')) {
      content = content.replace(/(## Related\n)/, `$1${relatedLine}\n`);
    } else {
      content = content.trimEnd() + `\n\n## Related\n${relatedLine}\n`;
    }

    fs.writeFileSync(filePath, content);

    // Log the update
    const logPath = path.join(WIKI_DIR, 'log.md');
    fs.appendFileSync(logPath, `${TODAY} | updated | concepts/${page.file} → added [[${newSlug}]]\n`);
  }

  return approved.length;
}

// ── Wiki system prompt ────────────────────────────────────────
const WIKI_SYSTEM = `You are a knowledge wiki writer. Write structured Markdown wiki pages about AI and technology concepts.
Always use this exact format:
---
created: ${TODAY}
updated: ${TODAY}
tags: [concept]
---
# [Title]

[One paragraph summary]

## Key Facts
- fact with [[backlinks]] to related concepts

## How It Works
[Technical explanation]

## Why It Matters
[Practical importance]

## Related
- [[concept-name]] — brief description

Use [[backlinks]] liberally. Only reference concepts that are genuinely related.
When context pages are provided, use their exact slug names for backlinks.
Be accurate and concise. Do not include anything outside this format.`;

// ── Process one task (3-stage pipeline) ──────────────────────
async function processTask(task) {
  const slug = task.slug || toSlug(task.topic);
  const filePath = path.join(WIKI_DIR, `concepts/${slug}.md`);

  broadcast('task-start', { id: task.id, topic: task.topic, slug });

  try {
    // ── Stage 1: Retrieve (no LLM) ────────────────────────────
    broadcast('task-stage', { id: task.id, stage: 1, label: 'Scanning wiki for context...' });
    const contextPages = findRelatedPages(task.topic, slug);
    const stageInfo = { stage1: contextPages.length };

    // Build context block for stage 2
    let contextBlock = '';
    if (contextPages.length > 0) {
      const slugList = contextPages.map(p => `  - ${p.slug}`).join('\n');
      const previews = contextPages.map(p =>
        `### ${p.slug}\n${p.content.slice(0, 400).trim()}`
      ).join('\n\n');
      contextBlock = `\n\nExisting related wiki pages (use these exact slug names for [[backlinks]]):\n${slugList}\n\nContent previews:\n${previews}`;
    }

    // ── Stage 2: Generate new page (LLM) ─────────────────────
    broadcast('task-stage', { id: task.id, stage: 2, label: `Writing page (${contextPages.length} context docs)...` });

    const content = await llamaGenerate(
      WIKI_SYSTEM,
      `Write a complete wiki page about: ${task.topic}${contextBlock}`
    );

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content.trim() + '\n');
    stageInfo.stage2 = content.length;

    // ── Stage 3: Back-propagate (LLM) ─────────────────────────
    let backlinksAdded = 0;
    if (contextPages.length > 0) {
      broadcast('task-stage', { id: task.id, stage: 3, label: `Updating ${contextPages.length} related pages...` });
      backlinksAdded = await backPropagate(slug, task.topic, contextPages) || 0;
    }
    stageInfo.stage3 = backlinksAdded;

    // Update _index.md
    const indexPath = path.join(WIKI_DIR, '_index.md');
    if (fs.existsSync(indexPath)) {
      let index = fs.readFileSync(indexPath, 'utf8');
      const entry = `- [[${slug}]] — ${task.topic}`;
      if (!index.includes(`[[${slug}]]`)) {
        if (index.includes('_(add as knowledge is captured)_')) {
          index = index.replace('_(add as knowledge is captured)_\n\n## Projects',
            `${entry}\n\n## Projects`);
          if (!index.includes(entry)) {
            index = index.replace('_(add as knowledge is captured)_',
              `${entry}\n_(add as knowledge is captured)_`);
          }
        } else {
          index += `\n${entry}`;
        }
        fs.writeFileSync(indexPath, index);
      }
    }

    // Update log
    const logPath = path.join(WIKI_DIR, 'log.md');
    fs.appendFileSync(logPath, `${TODAY} | created | concepts/${slug}.md | context:${stageInfo.stage1} backlinks:${stageInfo.stage3}\n`);

    broadcast('task-done', {
      id: task.id, slug,
      chars: content.length,
      file: `concepts/${slug}.md`,
      context: stageInfo.stage1,
      backlinks: stageInfo.stage3
    });
    return { status: 'done', slug, chars: content.length };

  } catch (err) {
    broadcast('task-error', { id: task.id, error: err.message });
    return { status: 'error', error: err.message };
  }
}

// ── Worker loop ──────────────────────────────────────────────
async function runWorker() {
  if (processing) return;
  processing = true;

  while (true) {
    queue = loadQueue();
    // Reset any tasks stuck in processing state from a previous run
    queue.tasks.filter(t => t.status === 'processing').forEach(t => {
      t.status = 'pending';
      delete t.startedAt;
    });
    const task = queue.tasks.find(t => t.status === 'pending');
    if (!task) break;

    task.status = 'processing';
    task.startedAt = new Date().toISOString();
    task.stage = 0;
    saveQueue(queue);
    broadcast('queue-update', queue.tasks);

    let result;
    try {
      result = await processTask(task);
    } catch (err) {
      console.error('Worker caught unhandled error:', err.message);
      result = { status: 'error', error: err.message };
    }

    task.status = result.status;
    task.finishedAt = new Date().toISOString();
    task.stage = null;
    if (result.slug) task.slug = result.slug;
    if (result.chars) task.chars = result.chars;
    if (result.error) task.error = result.error;
    saveQueue(queue);
    broadcast('queue-update', queue.tasks);
  }

  processing = false;
  broadcast('worker-idle', {});
}

// Watchdog — if a task has been processing for > 5min, reset it
setInterval(() => {
  const q = loadQueue();
  const now = Date.now();
  let changed = false;
  q.tasks.forEach(t => {
    if (t.status === 'processing' && t.startedAt) {
      const elapsed = now - new Date(t.startedAt).getTime();
      if (elapsed > 5 * 60 * 1000) {
        console.log(`Watchdog: resetting stuck task "${t.topic.slice(0,50)}"`);
        t.status = 'pending';
        delete t.startedAt;
        changed = true;
      }
    }
  });
  if (changed) {
    saveQueue(q);
    queue = q;
    broadcast('queue-update', q.tasks);
    if (!processing) runWorker();
  }
}, 60000); // check every 60s

// ── Routes ───────────────────────────────────────────────────
app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.push(res);
  res.write(`event: queue-update\ndata: ${JSON.stringify(queue.tasks)}\n\n`);
  req.on('close', () => { sseClients = sseClients.filter(c => c !== res); });
});

app.get('/queue', (req, res) => {
  queue = loadQueue();
  res.json(queue.tasks);
});

app.post('/add', (req, res) => {
  const topics = req.body.topics || (req.body.topic ? [req.body.topic] : []);
  if (!topics.length) return res.status(400).json({ error: 'No topics provided' });

  queue = loadQueue();
  const added = [];
  for (const topic of topics) {
    const id = Date.now() + Math.random().toString(36).slice(2, 6);
    const slug = toSlug(topic);
    if (queue.tasks.find(t => t.slug === slug)) continue;
    const task = { id, topic, slug, status: 'pending', createdAt: new Date().toISOString() };
    queue.tasks.push(task);
    added.push(task);
  }
  saveQueue(queue);
  broadcast('queue-update', queue.tasks);

  if (added.length) runWorker();
  res.json({ added: added.length, tasks: added });
});

app.delete('/task/:id', (req, res) => {
  queue = loadQueue();
  const task = queue.tasks.find(t => t.id === req.params.id);
  if (!task) return res.status(404).json({ error: 'Not found' });
  if (task.status === 'processing') return res.status(400).json({ error: 'Cannot delete while processing' });
  queue.tasks = queue.tasks.filter(t => t.id !== req.params.id);
  saveQueue(queue);
  broadcast('queue-update', queue.tasks);
  res.json({ ok: true });
});

app.post('/clear-done', (req, res) => {
  queue = loadQueue();
  queue.tasks = queue.tasks.filter(t => t.status !== 'done');
  saveQueue(queue);
  broadcast('queue-update', queue.tasks);
  res.json({ ok: true });
});

app.post('/reset-stuck', (req, res) => {
  queue = loadQueue();
  let count = 0;
  queue.tasks.forEach(t => {
    if (t.status === 'processing') {
      t.status = 'pending';
      delete t.startedAt;
      count++;
    }
  });
  saveQueue(queue);
  broadcast('queue-update', queue.tasks);
  processing = false;
  if (count) runWorker();
  res.json({ reset: count });
});

app.post('/reprocess-done', (req, res) => {
  queue = loadQueue();
  const slugFilter = req.body.slugs || null; // optional: only reprocess specific slugs
  let count = 0;
  queue.tasks.forEach(t => {
    if (t.status === 'done') {
      if (!slugFilter || slugFilter.includes(t.slug)) {
        t.status = 'pending';
        delete t.finishedAt;
        delete t.context;
        delete t.backlinks;
        count++;
      }
    }
  });
  saveQueue(queue);
  broadcast('queue-update', queue.tasks);
  if (count) runWorker();
  res.json({ requeued: count });
});

// ── Dashboard HTML ───────────────────────────────────────────
app.get('/', (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Tom Wiki Queue</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', system-ui, sans-serif; background: #0f0f0f; color: #e0e0e0; min-height: 100vh; }
  header { background: #1a1a2e; padding: 20px 32px; border-bottom: 1px solid #2a2a4a; display: flex; align-items: center; gap: 16px; }
  header h1 { font-size: 1.4rem; font-weight: 600; color: #a78bfa; }
  .badge { background: #2a2a4a; color: #7c7caa; padding: 3px 10px; border-radius: 20px; font-size: 0.75rem; }
  .badge.online { background: #14532d; color: #4ade80; }
  main { max-width: 900px; margin: 0 auto; padding: 32px 20px; }

  .add-box { background: #1a1a2e; border: 1px solid #2a2a4a; border-radius: 12px; padding: 24px; margin-bottom: 32px; }
  .add-box h2 { font-size: 1rem; color: #a78bfa; margin-bottom: 16px; }
  textarea { width: 100%; background: #0f0f0f; border: 1px solid #3a3a5a; color: #e0e0e0; border-radius: 8px; padding: 12px; font-size: 0.9rem; resize: vertical; min-height: 100px; line-height: 1.6; }
  textarea:focus { outline: none; border-color: #7c3aed; }
  .hint { font-size: 0.75rem; color: #555; margin-top: 6px; }
  .btn-row { display: flex; gap: 10px; margin-top: 12px; align-items: center; }
  button { cursor: pointer; border: none; border-radius: 8px; padding: 10px 20px; font-size: 0.9rem; font-weight: 500; transition: all 0.15s; }
  .btn-add { background: #7c3aed; color: white; }
  .btn-add:hover { background: #6d28d9; }
  .btn-clear { background: #2a2a2a; color: #888; }
  .btn-clear:hover { background: #333; color: #aaa; }
  .btn-stuck { background: #2a1a0a; color: #f59e0b; border: 1px solid #78350f; }
  .btn-stuck:hover { background: #3a2a0a; }

  .stats { display: flex; gap: 12px; margin-bottom: 24px; flex-wrap: wrap; }
  .stat { background: #1a1a2e; border: 1px solid #2a2a4a; border-radius: 10px; padding: 14px 20px; flex: 1; min-width: 100px; text-align: center; }
  .stat .num { font-size: 1.8rem; font-weight: 700; }
  .stat .label { font-size: 0.7rem; color: #666; text-transform: uppercase; letter-spacing: 1px; margin-top: 2px; }
  .num.pending { color: #fbbf24; }
  .num.processing { color: #60a5fa; }
  .num.done { color: #4ade80; }
  .num.error { color: #f87171; }

  .section-title { font-size: 0.8rem; color: #555; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; margin-top: 24px; }
  .task-list { display: flex; flex-direction: column; gap: 8px; }
  .task { background: #1a1a2e; border: 1px solid #2a2a4a; border-radius: 10px; padding: 14px 18px; display: flex; align-items: center; gap: 14px; transition: border-color 0.2s; }
  .task.processing { border-color: #3b82f6; background: #1a1a3e; animation: pulse 2s infinite; }
  .task.done { border-color: #166534; }
  .task.error { border-color: #7f1d1d; }
  @keyframes pulse { 0%,100% { opacity:1; } 50% { opacity:0.85; } }

  .task-icon { font-size: 1.2rem; flex-shrink: 0; }
  .task-info { flex: 1; min-width: 0; }
  .task-topic { font-size: 0.95rem; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .task-meta { font-size: 0.75rem; color: #555; margin-top: 3px; display: flex; align-items: center; gap: 6px; }
  .task-meta.processing { color: #60a5fa; }
  .task-meta.done { color: #4ade80; }
  .task-meta.error { color: #f87171; }

  .stage-pills { display: flex; gap: 4px; margin-top: 6px; }
  .stage-pill { font-size: 0.65rem; padding: 2px 8px; border-radius: 10px; font-weight: 600; letter-spacing: 0.5px; }
  .stage-pill.inactive { background: #1e1e2e; color: #444; border: 1px solid #2a2a3a; }
  .stage-pill.active { background: #1d3a5f; color: #60a5fa; border: 1px solid #3b82f6; animation: pulse 1.5s infinite; }
  .stage-pill.done-s { background: #14532d; color: #4ade80; border: 1px solid #166534; }

  .task-delete { background: none; border: none; color: #444; font-size: 1rem; padding: 4px 8px; cursor: pointer; border-radius: 4px; }
  .task-delete:hover { color: #f87171; background: #2a1a1a; }
  .spinner { display: inline-block; width: 12px; height: 12px; border: 2px solid #3b82f6; border-top-color: transparent; border-radius: 50%; animation: spin 0.7s linear infinite; flex-shrink: 0; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .empty { color: #444; text-align: center; padding: 40px; font-size: 0.9rem; }

  .pipeline-info { background: #0f1520; border: 1px solid #1e2a3a; border-radius: 8px; padding: 12px 16px; margin-bottom: 24px; font-size: 0.8rem; color: #556; line-height: 1.8; }
  .pipeline-info span { color: #7c7caa; font-weight: 600; }
</style>
</head>
<body>
<header>
  <h1>🧠 Tom Wiki Queue</h1>
  <span class="badge online" id="conn-badge">● Connected</span>
  <span class="badge" id="worker-badge">Worker: Idle</span>
</header>
<main>

  <div class="pipeline-info">
    <span>3-Stage Pipeline:</span>
    &nbsp;① Scan wiki for context (instant) →
    &nbsp;② Generate page with context (Gemma) →
    &nbsp;③ Back-propagate links to related pages (Gemma)
  </div>

  <div class="add-box">
    <h2>Add Research Topics</h2>
    <textarea id="topic-input" placeholder="One topic per line. Examples:&#10;Mixture of Experts (MoE)&#10;CUDA programming basics&#10;Agentic AI patterns&#10;Constitutional AI"></textarea>
    <p class="hint">One topic per line — each goes through all 3 stages. Ctrl+Enter to submit.</p>
    <div class="btn-row">
      <button class="btn-add" onclick="addTopics()">Add to Queue</button>
      <button class="btn-clear" onclick="clearDone()">Clear Completed</button>
      <button class="btn-stuck" onclick="resetStuck()">⚠ Reset Stuck</button>
    </div>
  </div>

  <div class="stats">
    <div class="stat"><div class="num pending" id="count-pending">0</div><div class="label">Pending</div></div>
    <div class="stat"><div class="num processing" id="count-processing">0</div><div class="label">Active</div></div>
    <div class="stat"><div class="num done" id="count-done">0</div><div class="label">Done</div></div>
    <div class="stat"><div class="num error" id="count-error">0</div><div class="label">Errors</div></div>
  </div>

  <div class="section-title">Task Queue</div>
  <div class="task-list" id="task-list"><div class="empty">No tasks yet. Add topics above.</div></div>
</main>

<script>
const icons = { pending: '⏳', processing: '⚡', done: '✅', error: '❌' };
const stageLabels = ['①', '②', '③'];
const stageTitles = ['Scan', 'Generate', 'Backlink'];
let tasks = [];
let stageState = {}; // taskId -> { stage, label }

function stagePills(taskId, status) {
  if (status !== 'processing') return '';
  const s = stageState[taskId] || { stage: 0 };
  return '<div class="stage-pills">' +
    [1, 2, 3].map(n => {
      let cls = 'inactive';
      if (n < s.stage) cls = 'done-s';
      else if (n === s.stage) cls = 'active';
      return \`<span class="stage-pill \${cls}">\${stageLabels[n-1]} \${stageTitles[n-1]}</span>\`;
    }).join('') +
    (s.label ? \`<span style="font-size:0.7rem;color:#60a5fa;margin-left:4px">\${s.label}</span>\` : '') +
    '</div>';
}

function renderTasks() {
  const el = document.getElementById('task-list');
  if (!tasks.length) { el.innerHTML = '<div class="empty">No tasks yet. Add topics above.</div>'; return; }

  const counts = { pending: 0, processing: 0, done: 0, error: 0 };
  tasks.forEach(t => counts[t.status] = (counts[t.status] || 0) + 1);
  document.getElementById('count-pending').textContent = counts.pending;
  document.getElementById('count-processing').textContent = counts.processing;
  document.getElementById('count-done').textContent = counts.done;
  document.getElementById('count-error').textContent = counts.error || 0;

  el.innerHTML = tasks.map(t => {
    let meta = '';
    if (t.status === 'processing') {
      meta = \`<div class="task-meta processing"><div class="spinner"></div> Processing...</div>\${stagePills(t.id, t.status)}\`;
    } else if (t.status === 'done') {
      const size = t.chars ? Math.round(t.chars/1000*10)/10+'KB' : '';
      const ctx = t.context != null ? \` · \${t.context} ctx\` : '';
      const bl = t.backlinks != null ? \` · \${t.backlinks} links added\` : '';
      meta = \`<div class="task-meta done">✓ \${size}\${ctx}\${bl} → \${t.slug}.md</div>\`;
    } else if (t.status === 'error') {
      meta = \`<div class="task-meta error">✕ \${t.error || 'unknown error'}</div>\`;
    } else {
      meta = \`<div class="task-meta">Queued \${t.createdAt ? new Date(t.createdAt).toLocaleTimeString() : ''}</div>\`;
    }

    const canDelete = t.status !== 'processing';
    return \`<div class="task \${t.status}">
      <span class="task-icon">\${icons[t.status] || '⏳'}</span>
      <div class="task-info">
        <div class="task-topic">\${t.topic}</div>
        \${meta}
      </div>
      \${canDelete ? \`<button class="task-delete" onclick="deleteTask('\${t.id}')" title="Remove">✕</button>\` : ''}
    </div>\`;
  }).join('');
}

function addTopics() {
  const input = document.getElementById('topic-input');
  const topics = input.value.split('\\n').map(l => l.trim()).filter(Boolean);
  if (!topics.length) return;
  fetch('/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topics })
  }).then(r => r.json()).then(d => {
    input.value = '';
  });
}

function deleteTask(id) { fetch('/task/' + id, { method: 'DELETE' }); }
function clearDone() { fetch('/clear-done', { method: 'POST' }); }
function resetStuck() {
  fetch('/reset-stuck', { method: 'POST' }).then(r => r.json()).then(d => {
    alert(d.reset ? \`Reset \${d.reset} stuck task(s)\` : 'No stuck tasks found');
  });
}

document.getElementById('topic-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); addTopics(); }
});

// SSE
const es = new EventSource('/events');
es.addEventListener('queue-update', e => {
  tasks = JSON.parse(e.data);
  renderTasks();
});
es.addEventListener('task-stage', e => {
  const d = JSON.parse(e.data);
  stageState[d.id] = { stage: d.stage, label: d.label };
  renderTasks();
});
es.addEventListener('task-done', e => {
  const d = JSON.parse(e.data);
  const t = tasks.find(t => t.id === d.id);
  if (t) { t.context = d.context; t.backlinks = d.backlinks; t.chars = d.chars; t.slug = d.slug; }
  delete stageState[d.id];
  renderTasks();
});
es.addEventListener('worker-idle', () => {
  document.getElementById('worker-badge').textContent = 'Worker: Idle';
  document.getElementById('worker-badge').style.color = '';
});
es.addEventListener('task-start', e => {
  document.getElementById('worker-badge').textContent = 'Worker: Active';
  document.getElementById('worker-badge').style.color = '#60a5fa';
});
es.onopen = () => {
  document.getElementById('conn-badge').textContent = '● Connected';
  document.getElementById('conn-badge').className = 'badge online';
};
es.onerror = () => {
  document.getElementById('conn-badge').textContent = '● Disconnected';
  document.getElementById('conn-badge').className = 'badge';
};

renderTasks();
</script>
</body>
</html>`);
});

// ── Start ────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Wiki Queue Dashboard → http://localhost:${PORT}`);
  console.log(`Wiki dir: ${WIKI_DIR}`);
  const pending = queue.tasks.filter(t => t.status === 'pending' || t.status === 'processing');
  if (pending.length) {
    pending.filter(t => t.status === 'processing').forEach(t => t.status = 'pending');
    saveQueue(queue);
    console.log(`Resuming ${pending.length} pending tasks...`);
    runWorker();
  }
});
