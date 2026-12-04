const checkpointInterval = 60_000;
const prefix = id => "versions/" + id + "/";

export async function checkpoint(data, previous, force) {
  if (!previous) return;
  const base = prefix(previous.id);
  const now = Date.now();
  if (!force) {
    const keys = await data.keys(base);
    if (keys.some(key => now - Number(key.slice(base.length, base.length + 13)) < checkpointInterval)) return;
  }
  await data.set(base + now + "-" + crypto.randomUUID(), {
    time: previous.updatedAt ?? now,
    title: previous.title,
    body: previous.body,
  });
}

export async function readVersions(data, id) {
  const keys = await data.keys(prefix(id));
  const versions = await Promise.all(keys.sort().reverse().map(key => data.get(key)));
  return versions.filter(Boolean);
}
