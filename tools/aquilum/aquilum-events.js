// The Aquilum prefetcher uses a Tauri event to invalidate its native cache.
// Hub records arrive through hub.data.watch in this build.
export async function listen() {
  return () => {};
}
