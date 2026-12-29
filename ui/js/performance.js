// Opt in from DevTools. Keep only bounded numeric samples, never keys or values.
const enabled = new URLSearchParams(location.search).has("hub-perf");
const samples = [];
if (enabled) window.__hubPerformance = samples;

export function measure(stage, start, bytes) {
  if (!enabled) return;
  if (samples.length >= 512) samples.splice(0,128);
  samples.push({stage, ms:performance.now()-start, bytes, heap:performance.memory?.usedJSHeapSize});
}

export function instrument(core) {
  if (!enabled) return;
  for (const name of ["dump","dumpKeys","startup","homeHistory","historyReport","dashboard","activitySuggestions","knowledgeNoteMetadata","get","unlock","autoUnlock","set","batch","remove"]) {
    const call = core[name];
    if (!call) continue;
    core[name] = async function(...args) {
      const t = performance.now();
      const value = await call.apply(this,args);
      const end = performance.now();
      measure(name,t);
      if (value && ["dump","dumpKeys","startup","homeHistory","historyReport","dashboard","activitySuggestions","knowledgeNoteMetadata","get"].includes(name)) {
        const bytes = value instanceof Blob ? value.size : new TextEncoder().encode(JSON.stringify(value)).length;
        measure("payloadEstimate",end,bytes);
      }
      return value;
    };
  }
}
