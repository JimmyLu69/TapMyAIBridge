// Optional desktop downloads. Only an explicitly enabled provider can receive
// registry identifiers. No raw forwarding, arbitrary URLs, pathnames, or flags.
import { setTimeout as wait } from 'node:timers/promises';

export function validRegistryID(service, model) {
  if (typeof model !== 'string' || !model.length || model.length > 180 || model.includes('..')) return false;
  if (service === 'ollama') {
    return /^(?:[a-z0-9][a-z0-9_-]*\/)?[a-z0-9][a-z0-9_.-]*(?::[a-z0-9][a-z0-9_.-]*)?$/i.test(model);
  }
  return service === 'lmstudio' && /^[a-z0-9][a-z0-9_-]*\/[a-z0-9][a-z0-9_.-]*$/i.test(model);
}

function count(value) { return Number.isSafeInteger(value) && value >= 0 ? value : undefined; }

export async function downloadModel(service, port, key, model, signal, progress) {
  if (!validRegistryID(service,model)) throw new Error('Invalid model.');
  async function call(path, body) {
    const result = await fetch('http://127.0.0.1:' + port + path,{
      method:body ? 'POST' : 'GET',redirect:'error',signal,
      headers:{'Content-Type':'application/json',...(key ? {Authorization:'Bearer '+key} : {})},
      body:body ? JSON.stringify(body) : undefined
    });
    if (!result.ok) {
      await result.body?.cancel();
      throw new Error('HTTP '+result.status);
    }
    return result;
  }
  if (service === 'ollama') {
    const response = await call('/api/pull',{model,stream:true});
    const layers = new Map();
    let tail = '';
    function read(line) {
      if (line.length > 1048576) throw new Error('Invalid progress.');
      if (!line.trim()) return;
      const part = JSON.parse(line);
      if (part?.error) throw new Error('Failed.');
      if (part?.status === 'success') return true;
      if (typeof part?.digest === 'string' && part.digest.length <= 128 && count(part.total)) {
        if (layers.size >= 2048 && !layers.has(part.digest)) throw new Error('Too many layers.');
        const previous = layers.get(part.digest);
        layers.set(part.digest,{received:Math.min(part.total,count(part.completed) ?? previous?.received ?? 0), total:part.total});
        let total = 0, received = 0;
        for (const layer of layers.values()) { total += layer.total; received += layer.received; }
        progress({received:count(received),total:count(total)});
      }
    }
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      let start = 0;
      for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n',start)) {
        if (read(tail + chunk.slice(start,end))) return;
        tail = '';
        start = end + 1;
      }
      tail += chunk.slice(start);
      if (tail.length > 1048576) throw new Error('Invalid progress.');
    }
    if (!read(tail)) throw new Error('Interrupted.');
    return;
  }
  const start = await (await call('/api/v1/models/download',{model})).json();
  if (start?.status === 'already_downloaded' || start?.status === 'completed') return;
  const job = start?.job_id;
  if (typeof job !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(job)) throw new Error('Invalid download.');
  let current = start;
  for (;;) {
    if (!current || current.job_id !== job || !['downloading','paused','completed'].includes(current.status))
      throw new Error('Download failed.');
    progress({received:count(current.downloaded_bytes),total:count(current.total_size_bytes),paused:current.status === 'paused'});
    if (current.status === 'completed') return;
    await wait(2000,undefined,{signal});
    current = await (await call('/api/v1/models/download/status/'+job)).json();
  }
}
