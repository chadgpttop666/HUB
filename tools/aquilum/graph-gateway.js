import { editorMarkdownSupport } from "../src/components/Editor/extensions/markdownConfig";

const day = 86_400_000;
const goldenAngle = Math.PI * (3 - Math.sqrt(5));
let notes = [];
let paths = [];
let revision = 0;
const noteIds = new Map();

export function wikiTargets(body) {
  const targets = new Set();
  editorMarkdownSupport.language.parser.parse(body).iterate({
    enter(node) {
      if (node.name === "WikiLinkTarget") targets.add(body.slice(node.from, node.to).trim());
    },
  });
  return targets;
}

export function setGraphNotes(values) {
  notes = values;
}

export function noteIdFromPath(path) {
  return noteIds.get(path);
}

function normalizeTitle(title) {
  return title.split("#")[0].replace(/\.md$/i, "").trim().toLocaleLowerCase();
}

function layout(degrees, edges) {
  const positions = new Float32Array(degrees.length * 2);
  const neighbors = Array.from(degrees, () => []);
  for (let i = 0; i < edges.length; i += 2) {
    const source = edges[i];
    const target = edges[i + 1];
    neighbors[source].push(target);
    neighbors[target].push(source);
  }
  const order = Array.from(degrees.keys()).sort((a, b) => degrees[b] - degrees[a]);
  const visited = new Uint8Array(degrees.length);
  const components = [];
  for (const root of order) {
    if (visited[root]) continue;
    const queue = [root];
    visited[root] = 1;
    for (let slot = 0; slot < queue.length; slot++) {
      for (const linked of neighbors[queue[slot]]) {
        if (visited[linked]) continue;
        visited[linked] = 1;
        queue.push(linked);
      }
    }
    components.push(queue);
  }
  const width = Math.ceil(Math.sqrt(components.length));
  const cellSize = Math.max(12, Math.sqrt(components[0]?.length || 1) * 9);
  for (const [component, group] of components.entries()) {
    const x = (component % width) * cellSize;
    const y = Math.floor(component / width) * cellSize;
    for (const [order, index] of group.entries()) {
      const radius = Math.sqrt(order) * 4.2;
      positions[index * 2] = x + Math.cos(goldenAngle * order) * radius;
      positions[index * 2 + 1] = y + Math.sin(goldenAngle * order) * radius;
    }
  }
  return positions;
}

export async function loadGraphSnapshot() {
  const byTitle = new Map();
  const byPath = new Map();
  noteIds.clear();
  paths = notes.map((note, index) => {
    const title = normalizeTitle(note.title);
    if (title && !byTitle.has(title)) byTitle.set(title, index);
    const relative = normalizeTitle([note.folder, note.title].filter(Boolean).join("/"));
    if (relative && !byPath.has(relative)) byPath.set(relative, index);
    const path = '/' + note.id + '/' + (note.title.trim().replace(/[\\/]/g, '∕') || 'Без названия') + '.md';
    noteIds.set(path, note.id);
    return path;
  });
  const degrees = new Uint32Array(notes.length);
  const edges = [];
  const seen = new Set();
  for (const [source, note] of notes.entries()) {
    for (const target of wikiTargets(note.body)) {
      const name = normalizeTitle(target).replace(/^\//, "");
      const index = name.includes("/") ? byPath.get(name) : byTitle.get(name);
      if (index === undefined || index === source) continue;
      const key = Math.min(index, source) + "/" + Math.max(index, source);
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push(source, index);
      degrees[source]++;
      degrees[index]++;
    }
  }
  return {
    nodeCount: notes.length,
    edgeCount: edges.length / 2,
    epoch: { low: ++revision, high: 0 },
    positions: layout(degrees, edges),
    createdDays: Float32Array.from(notes, note => note.createdAt / day),
    modifiedDays: Float32Array.from(notes, note => note.updatedAt / day),
    degrees,
    edges: new Uint32Array(edges),
  };
}

export async function loadGraphPaths(epoch, indices) {
  return epoch.low === revision ? indices.map(index => paths[index] || "") : [];
}
