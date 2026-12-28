// Computer-owned completions. The phone only submits a task and reads snapshots.
// No remote URLs, API keys, instructions or inputs are kept in the result files.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { downloadModel, validRegistryID } from './downloads.mjs';

const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const limit = 2 * 1024 * 1024;
const ttl = 7 * 86400000;
const terminal = state => !['queued', 'running'].includes(state);
const now = () => new Date().toISOString();
const reasoningKinds = new Set(['reasoning_content','reasoning','thinking','analysis','reasoning_text']);
function value(input) {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) return input.map(value).join('');
  if (!input || typeof input !== 'object') return '';
  const text = input.text ?? input.content;
  return typeof text === 'string' ? text : '';
}

// Allow cold model loads before the first byte. Later reads share a sliding
// idle deadline. Aborting a POST never implies it is safe to submit again.
export function streamDeadline(controller, first = 300000, idle = 120000) {
  const expire = () => controller.abort(new DOMException('Stream timed out', 'TimeoutError'));
  let timer = setTimeout(expire, first);
  let started = false;
  return {
    progress() {
      if (started) return timer.refresh();
      started = true;
      clearTimeout(timer);
      timer = setTimeout(expire, idle);
    },
    close() { clearTimeout(timer); }
  };
}

export async function collect(response, update, progress = () => {}) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('HTTP ' + response.status);
  }
  let ended = false;
  function accept(event) {
    if (event.error) throw new Error('upstream');
    const choice = event.choices?.[0];
    const envelope = choice ?? event;
    const part = envelope.delta ?? envelope.message ?? envelope;
    const chunks = Array.isArray(part.content) ? part.content : [part.content];
    let content = '', inline = '';
    for (const item of chunks) {
      const kind = String(item?.type || '').toLowerCase();
      if (reasoningKinds.has(kind))
        inline += value(item[kind] ?? item.thinking ?? item.reasoning ?? item);
      else content += value(item);
    }
    let details = '';
    for (const field of reasoningKinds) {
      details = value(part[field]);
      if (details) break;
    }
    update(content || value(choice?.text) || value(event.response),
           details || inline,
           event.usage?.completion_tokens ?? event.timings?.predicted_n ?? event.eval_count,
           choice?.finish_reason ?? event.done_reason);
    if (choice?.finish_reason || event.done === true) ended = true;
    return event.done === true;
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'application/json') {
    let text = '', bytes = 0;
    const decoder = new TextDecoder();
    for await (const chunk of response.body) {
      if (chunk.byteLength) progress();
      bytes += chunk.byteLength;
      if (bytes > limit * 4) throw new Error('size');
      text += decoder.decode(chunk,{stream:true});
    }
    const event = JSON.parse(text + decoder.decode());
    accept(event);
    if (event.done === false) throw new Error('interrupted');
    return;
  }
  let tail = '', lines = [], length = 0;
  function dispatch() {
    const data = lines.join('\n').trim();
    lines = [];
    length = 0;
    if (!data) return false;
    if (data === '[DONE]') return true;
    return accept(JSON.parse(data));
  }
  function read(line) {
    if (!line) return dispatch();
    if (line.length > limit) throw new Error('event');
    if (!lines.length && line.trimStart().startsWith('{')) {
      const raw = JSON.parse(line);
      accept(raw);
      return raw.done === true;
    }
    if (!line.startsWith('data:')) return false;
    const next = line.slice(5).trimStart();
    if (next === '[DONE]') { if (lines.length) dispatch(); return true; }
    lines.push(next);
    length += next.length;
    if (lines.length > 512 || length > limit) throw new Error('event');
    // A complete object may be the last line on a long-lived connection.
    // Only defer parsing when more lines are needed to complete the event.
    if (next.endsWith('}')) {
      let event;
      try { event = JSON.parse(lines.join('\n')); } catch { return false; }
      lines = [];
      length = 0;
      return accept(event);
    }
    return false;
  }
  let afterCR = false;
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    if (!part) continue;
    progress();
    let start = afterCR && part[0] === '\n' ? 1 : 0;
    afterCR = false;
    for (let i = start; i < part.length; i++) {
      if (part[i] !== '\n' && part[i] !== '\r') continue;
      const line = tail + part.slice(start, i);
      tail = '';
      if (read(line.trimEnd())) return;
      if (part[i] === '\r') {
        if (part[i+1] === '\n') i++;
        else if (i === part.length - 1) afterCR = true;
      }
      start = i + 1;
    }
    tail += part.slice(start);
    if (tail.length > limit) throw new Error('size');
  }
  if (tail && read(tail.trimEnd())) return;
  if (!dispatch() && !ended) throw new Error('interrupted');
}

// A single FIFO per installation. Inputs live only in the bounded in-memory queue.
// Different services own their result files and never receive one another's results.
export class ComputerQueue {
  waiting = [];
  current = null;
  switching = false;
  get busy() { return !!this.current || !!this.waiting.length; }
  position(store,id) {
    const index = this.waiting.findIndex(row => row.store === store && row.job.id === id);
    return index < 0 ? undefined : index + 1;
  }
  pump() {
    if (this.current || !this.waiting.length) return;
    const row = this.waiting.shift();
    this.current = row;
    row.store.execute(row).finally(() => { this.current = null; this.pump(); });
  }
}

function contextRequest(body, Fail) {
  const invalid = () => new Fail(400,'bad-context','Check messages and attachments.');
  if (!Array.isArray(body?.messages) || !body.messages.length || body.messages.length > 512 ||
      body.messages.at(-1)?.role !== 'user') throw invalid();
  let size = 0;
  const messages = body.messages.map((message,i) => {
    const role = message?.role;
    if (!['system','user','assistant'].includes(role) || (role === 'system' && i !== 0)) throw invalid();
    let content = message.content;
    if (typeof content === 'string' && content.trim()) {
      size += Buffer.byteLength(content);
    } else if (role === 'user' && Array.isArray(content) && content.length && content.length <= 32) {
      content = content.map(part => {
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          size += Buffer.byteLength(part.text);
          return { type:'text', text:part.text };
        }
        const url = part?.image_url?.url;
        if (part?.type !== 'image_url' || typeof url !== 'string' ||
            !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) throw invalid();
        size += url.length;
        return { type:'image_url', image_url:{url} };
      });
    } else throw invalid();
    return {role,content};
  });
  if (size > 24 * 1024 * 1024) throw new Fail(413,'too-big','Context too large.');
  const out = {messages};
  if (body.reasoning_effort != null) {
    if (typeof body.reasoning_effort !== 'string' || !/^[a-z_-]{1,24}$/i.test(body.reasoning_effort)) throw invalid();
    out.reasoning_effort = body.reasoning_effort;
  }
  if (body.reasoning_budget_tokens != null) {
    const n = body.reasoning_budget_tokens;
    if (!Number.isSafeInteger(n) || n <= 0 || n > 1048576) throw invalid();
    out.reasoning_budget_tokens = n;
  }
  return out;
}

export function visibleAnswer(content) {
  const pieces = content.split(/(<\/?(?:think|thinking|analysis|reasoning)>)/ig);
  let depth = 0, result = '';
  for (const piece of pieces) {
    if (/^<\//.test(piece) && /^<\/(?:think|thinking|analysis|reasoning)>$/i.test(piece)) {
      if (!depth) result = ''; // Some servers omit the opening tag.
      else depth--;
    } else if (/^<(?:think|thinking|analysis|reasoning)>$/i.test(piece)) depth++;
    else if (!depth) result += piece;
  }
  return result.trim();
}

export class ComputerTasks {
  constructor(directory, apiPort, Fail, apiHost = '127.0.0.1', scheduler = new ComputerQueue()) {
    this.directory = directory;
    this.apiPort = apiPort;
    this.apiHost = apiHost;
    this.Fail = Fail;
    this.jobs = new Map();
    this.scheduler = scheduler;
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
      this.scheduler.waiting = this.scheduler.waiting.filter(row => row.job !== job);
      job.state = job.download?.service === 'lmstudio' ? 'interrupted' : 'cancelled';
      if (this.scheduler.transfer?.job === job) this.scheduler.transfer.abort.abort();
      job.updated = now();
      if (this.active?.id === id) this.active.abort.abort();
      this.persist(job);
    }
    return job;
  }

  requestDownload(input, service, key) {
    if (typeof input?.id !== 'string' || !uuid.test(input.id) || !validRegistryID(service,input.model) ||
        Object.keys(input).some(k => !['id','model'].includes(k))) {
      throw new this.Fail(400,'bad-download','Use a model identifier from the registry.');
    }
    if (this.jobs.has(input.id)) return this.read(input.id);
    if (this.scheduler.transfer) throw new this.Fail(409,'busy','A download is already in progress.');
    this.prune();
    const job = { id:input.id,model:input.model,state:'running',created:now(),updated:now(),content:'',reasoning:'',
      tokens:0,seconds:0,download:{service} };
    this.persist(job);
    this.jobs.set(job.id,job);
    const abort = new AbortController();
    this.scheduler.transfer = {job,abort};
    this.transfer(job,service,key,abort);
    return job;
  }

  async transfer(job,service,key,abort) {
    const timer = setTimeout(() => abort.abort(),24 * 3600000);
    const start = Date.now();
    let saved = start;
    try {
      await downloadModel(service,this.apiPort,key,job.model,abort.signal,update => {
        if (terminal(job.state)) return;
        job.download = {service,...update};
        job.updated = now();
        job.seconds = (Date.now()-start)/1000;
        if (Date.now()-saved > 5000) { this.persist(job); saved = Date.now(); }
      });
      if (!terminal(job.state)) {
        job.state = 'done';
        if (job.download.total) job.download.received = job.download.total;
      }
    } catch (error) {
      if (!terminal(job.state)) {
        job.state = abort.signal.aborted ? 'interrupted' : 'failed';
        if (/^HTTP \d+$/.test(error.message)) job.error = error.message;
      }
    } finally {
      clearTimeout(timer);
      this.scheduler.transfer = null;
      job.updated = now();
      job.seconds = (Date.now()-start)/1000;
      if (this.jobs.get(job.id) === job) {
        try { this.persist(job); } catch { job.state = 'failed'; }
      }
      try { this.prune(); } catch { /* retry during scheduled cleanup */ }
    }
  }

  submit(input, key, options = {}) {
    const context = options.context;
    const steps = options.steps;
    if (typeof input?.id !== 'string' || !uuid.test(input.id) ||
        (!context && (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 512000)) ||
        typeof input.model !== 'string' || input.model.length > 400) {
      throw new this.Fail(400, 'bad-task', 'Invalid task.');
    }
    if (this.jobs.has(input.id)) return this.read(input.id);
    if (this.scheduler.switching) throw new this.Fail(409,'operation-running','Model switch in progress.');
    if (this.scheduler.waiting.length >= 8) throw new this.Fail(429, 'busy', 'Queue full.');
    this.prune();
    const job = { id: input.id, model: input.model, state: 'queued', created: now(), updated: now(),
                  content: '', reasoning: '', tokens: 0, seconds: 0 };
    const request = context ? contextRequest(context,this.Fail) : undefined;
    if (steps) { job.stepCount = steps.length; job.outputs = []; }
    this.persist(job);
    this.jobs.set(job.id, job);
    this.scheduler.waiting.push({ store:this, job, prompt:input.prompt, request,
      steps:steps || [{target:this, key, model:input.model}] });
    this.scheduler.pump();
    return job;
  }

  snapshot(job) {
    return { ...job, position:this.scheduler.position(this,job.id), receipt:true, receiptTicket:true };
  }

  async execute({job, prompt, request, steps}) {
    const abort = new AbortController();
    this.active = { id: job.id, abort };
    const timer = setTimeout(() => abort.abort(new DOMException('Task timed out', 'TimeoutError')), 24 * 3600000);
    let deadline;
    const start = Date.now();
    let saved = start, bytes = 0, estimated = false;
    try {
      job.state = 'running';
      for (const [index,step] of steps.entries()) {
        if (terminal(job.state)) return;
        abort.signal.throwIfAborted();
        const {target,key,model} = step;
        job.model = model;
        let input = prompt;
        if (job.outputs) {
          job.step = index + 1;
          job.service = step.service;
          for (const [i,output] of job.outputs.entries()) {
            input += '\n\nStep ' + (i+1) + ' (' + output.role + '):\n' + output.text;
          }
        }
        const data = request || {messages:[
          ...(step.system ? [{role:'system',content:step.system}] : []),
          {role:'user',content:input}
        ]};
        job.content = '';
        job.reasoning = '';
        job.updated = now();
        this.persist(job);
        const begin = Date.now(), prior = job.tokens;
        let chars = 0, reported = false;
        deadline = streamDeadline(abort);
        const response = await fetch('http://' + target.apiHost + ':' + target.apiPort + '/v1/chat/completions', {
          method:'POST', signal:abort.signal, redirect:'error',
          headers:{'Content-Type':'application/json', ...(key ? {Authorization:'Bearer ' + key} : {}), Accept:'text/event-stream'},
          body:JSON.stringify({ model:model || undefined, ...data, stream:true, stream_options:{include_usage:true} })
        });
        await collect(response, (content, reasoning, tokens, reason) => {
          if (terminal(job.state)) return;
          bytes += Buffer.byteLength(content) + Buffer.byteLength(reasoning);
          if (bytes > limit) throw new Error('size');
          job.content += content;
          job.reasoning += reasoning;
          if (reason === 'length') job.limited = true;
          if (reason && !['stop','length','eos','end_turn'].includes(reason)) throw new Error('unfinished');
          if (Number.isSafeInteger(tokens) && tokens > 0) { job.tokens = prior + tokens; reported = true; }
          const time = Date.now();
          job.seconds = (time - start) / 1000;
          if (bytes && job.first == null) job.first = job.seconds;
          for (const c of content + reasoning) chars += c.codePointAt(0) >= 0x2e80 ? 0.7 : 0.25;
          if (!reported) job.tokens = prior + Math.ceil(chars);
          job.estimated = estimated || !reported;
          job.updated = now();
          if (time - saved >= 2000) { this.persist(job); saved = time; }
        }, deadline.progress);
        deadline.close();
        abort.signal.throwIfAborted();
        if (terminal(job.state)) return;
        if (job.limited) { job.state = 'interrupted'; break; }
        const text = visibleAnswer(job.content);
        if (!text) throw new Error('empty');
        estimated ||= !reported;
        if (job.outputs) {
          job.outputs.push({ text, service:step.service, role:step.role, model,
            tokens:job.tokens - prior, seconds:(Date.now() - begin)/1000 });
          job.content = text;
          job.reasoning = '';
          this.persist(job);
        }
      }
      if (!terminal(job.state)) job.state = 'done';
    } catch (e) {
      if (!terminal(job.state)) {
        job.state = bytes ? 'interrupted' : 'failed';
        if (abort.signal.reason?.name === 'TimeoutError') job.error = 'Stream timed out';
        if (/^HTTP \d+$/.test(e.message)) job.error = e.message;
        if (e.message === 'size') job.error = 'Output limit';
        if (e.message === 'empty') job.error = 'No answer';
      }
    } finally {
      deadline?.close();
      clearTimeout(timer);
      job.updated = now();
      job.seconds = (Date.now() - start) / 1000;
      if (this.jobs.get(job.id) === job) {
        try { this.persist(job); } catch { job.state = 'failed'; }
      }
      try { this.prune(); } catch { /* retry during scheduled cleanup */ }
      this.active = null;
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
