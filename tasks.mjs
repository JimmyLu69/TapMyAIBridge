// Computer-owned completions. The phone only submits a task and reads snapshots.
// No remote URLs, API keys, instructions or inputs are kept in the result files.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const limit = 2 * 1024 * 1024;
const ttl = 7 * 86400000;
const terminal = state => !['queued', 'running'].includes(state);
const now = () => new Date().toISOString();
const value = x => typeof x === 'string' ? x : Array.isArray(x) ? x.map(t => value(t?.text ?? t?.content)).join('') : '';

export async function collect(response, update) {
  if (!response.ok) throw new Error('HTTP ' + response.status);
  let ended = false;
  function accept(event) {
    if (event.error) throw new Error('upstream');
    const choice = event.choices?.[0];
    const part = choice?.delta ?? choice?.message ?? {};
    update(value(part.content), value(part.reasoning_content ?? part.reasoning ?? part.thinking),
           event.usage?.completion_tokens, choice?.finish_reason);
    if (choice?.finish_reason) ended = true;
  }
  if (response.headers.get('content-type')?.includes('application/json')) {
    accept(await response.json());
    return;
  }
  let tail = '', lines = [];
  function dispatch() {
    const data = lines.join('\n').trim();
    lines = [];
    if (!data) return false;
    if (data === '[DONE]') return true;
    accept(JSON.parse(data));
    return false;
  }
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    tail += part;
    if (tail.length > limit) throw new Error('size');
    let i;
    while ((i = tail.indexOf('\n')) >= 0) {
      const line = tail.slice(0, i).trimEnd();
      tail = tail.slice(i + 1);
      if (!line) { if (dispatch()) return; }
      else if (line.startsWith('data:')) {
        if (lines.length && /^[\[{]/.test(line.slice(5).trimStart()) && /[}\]]$/.test(lines.at(-1).trim()) && dispatch()) return;
        lines.push(line.slice(5).trimStart());
        if (lines.length > 512) throw new Error('event');
      }
    }
  }
  if (tail.startsWith('data:')) lines.push(tail.slice(5).trim());
  if (!dispatch() && !ended) throw new Error('interrupted');
}

export class ComputerTasks {
  constructor(directory, apiPort, Fail, apiHost = '127.0.0.1') {
    this.directory = directory;
    this.apiPort = apiPort;
    this.apiHost = apiHost;
    this.Fail = Fail;
    this.jobs = new Map();
    this.queue = [];
    this.active = null;
    this.started = false;
  }

  open() {
    if (this.started) return;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(this.directory)) {
      if (file.endsWith('.json.tmp') && uuid.test(file.slice(0, -9))) {
        rmSync(join(this.directory, file), { force: true });
        continue;
      }
      if (!file.endsWith('.json') || !uuid.test(file.slice(0, -5))) continue;
      const path = join(this.directory, file);
      let job;
      try { job = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
      if (job?.id + '.json' !== file || typeof job.updated !== 'string') continue;
      if (!terminal(job.state)) {
        job.state = 'interrupted';
        job.updated = now();
        this.persist(job);
      }
      this.jobs.set(job.id, job);
    }
    this.prune();
    this.started = true;
  }

  persist(job) {
    const path = join(this.directory, job.id + '.json');
    writeFileSync(path + '.tmp', JSON.stringify(job), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }

  prune() {
    const completed = [...this.jobs.values()].filter(j => terminal(j.state)).sort((a,b) => b.updated.localeCompare(a.updated));
    for (const [i, j] of completed.entries()) {
      if (i >= 100 || Date.now() - Date.parse(j.updated) > ttl) this.remove(j.id);
    }
  }

  remove(id) {
    const job = this.jobs.get(id);
    if (job && !terminal(job.state)) throw new this.Fail(409, 'busy', 'Cancel first.');
    if (job) {
      for (const suffix of ['.json', '.json.tmp']) rmSync(join(this.directory, id + suffix), { force: true });
      this.jobs.delete(id);
    }
    return {};
  }

  read(id) {
    const job = this.jobs.get(id);
    if (!job) throw new this.Fail(404, 'no-task', 'Task not found.');
    return job;
  }

  cancel(id) {
    const job = this.read(id);
    if (!terminal(job.state)) {
      this.queue = this.queue.filter(row => row.job.id !== id);
      job.state = 'cancelled';
      job.updated = now();
      if (this.active?.id === id) this.active.abort.abort();
      this.persist(job);
    }
    return job;
  }

  submit(input, key) {
    if (!uuid.test(input?.id) || typeof input.id !== 'string' || typeof input.prompt !== 'string' ||
        !input.prompt.trim() || Buffer.byteLength(input.prompt) > 512000 ||
        typeof input.model !== 'string' || input.model.length > 400) {
      throw new this.Fail(400, 'bad-task', 'Invalid task.');
    }
    if (this.jobs.has(input.id)) return this.read(input.id);
    if (this.queue.length >= 8) throw new this.Fail(429, 'busy', 'Queue full.');
    this.prune();
    const job = { id: input.id, model: input.model, state: 'queued', created: now(), updated: now(),
                  content: '', reasoning: '', tokens: 0, seconds: 0 };
    this.persist(job);
    this.jobs.set(job.id, job);
    this.queue.push({ job, key, prompt: input.prompt });
    this.pump();
    return job;
  }

  async pump() {
    if (this.active || !this.queue.length) return;
    const { job, prompt, key } = this.queue.shift();
    const abort = new AbortController();
    this.active = { id: job.id, abort };
    const timer = setTimeout(() => abort.abort(), 24 * 3600000);
    const start = Date.now();
    let saved = start, bytes = 0, chars = 0, reported = false;
    try {
      job.state = 'running';
      job.updated = now();
      this.persist(job);
      const response = await fetch('http://' + this.apiHost + ':' + this.apiPort + '/v1/chat/completions', {
        method: 'POST', signal: abort.signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}), Accept: 'text/event-stream' },
        body: JSON.stringify({ model: job.model || undefined, messages: [{ role: 'user', content: prompt }],
                              stream: true, stream_options: { include_usage: true } })
      });
      await collect(response, (content, reasoning, tokens, reason) => {
        if (terminal(job.state)) return;
        bytes += Buffer.byteLength(content) + Buffer.byteLength(reasoning);
        if (bytes > limit) throw new Error('size');
        job.content += content;
        job.reasoning += reasoning;
        if (reason === 'length') job.limited = true;
        if (Number.isSafeInteger(tokens) && tokens > 0) { job.tokens = tokens; reported = true; }
        const time = Date.now();
        job.seconds = (time - start) / 1000;
        if (bytes && job.first == null) job.first = job.seconds;
        for (const c of content + reasoning) chars += c.codePointAt(0) >= 0x2e80 ? 0.7 : 0.25;
        if (!reported) job.tokens = Math.ceil(chars);
        job.estimated = !reported;
        job.updated = now();
        if (time - saved >= 2000) { this.persist(job); saved = time; }
      });
      if (!terminal(job.state)) job.state = !bytes ? 'failed' : job.limited ? 'interrupted' : 'done';
    } catch (e) {
      if (!terminal(job.state)) {
        job.state = bytes ? 'interrupted' : 'failed';
        if (/^HTTP \d+$/.test(e.message)) job.error = e.message;
      }
    } finally {
      clearTimeout(timer);
      job.updated = now();
      job.seconds = (Date.now() - start) / 1000;
      // Cancellation may be followed immediately by deletion, before fetch rejects.
      if (this.jobs.get(job.id) === job) {
        try { this.persist(job); } catch { job.state = 'failed'; }
      }
      try { this.prune(); } catch { /* retry during scheduled cleanup */ }
      this.active = null;
      this.pump();
    }
  }
}

function sampleCPU() {
  return os.cpus().reduce((s, c) => [s[0] + c.times.idle, s[1] + Object.values(c.times).reduce((a,b) => a+b, 0)], [0,0]);
}
export function parseGPU(output) {
  return output.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const cells = line.split(',').map(x => x.trim());
    const [power, temperature, total, used, usage] = cells.splice(-5).reverse().map(x => x && Number.isFinite(+x) ? +x : null);
    return { name: cells.join(', '), usage, used, total, temperature, power };
  });
}

let cached, refreshed = 0;
export function machine() {
  if (cached && Date.now() - refreshed < 2000) return cached;
  refreshed = Date.now();
  cached = (async () => {
    const before = sampleCPU();
    const gpu = run('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
                    '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 2500, maxBuffer: 65536 })
      .then(result => parseGPU(result.stdout)).catch(() => []);
    await new Promise(resolve => setTimeout(resolve, 350));
    const after = sampleCPU();
    const cpu = 100 * (1 - (after[0]-before[0]) / Math.max(1, after[1]-before[1]));
    return { cpu: Math.min(100, Math.max(0, cpu)), ram: os.totalmem() - os.freemem(), total: os.totalmem(), gpu: await gpu };
  })();
  return cached;
}
