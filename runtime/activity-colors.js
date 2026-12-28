"use strict";

(() => {
  const prefix = "activity-colors/";
  const valid = color => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color);
  const normalize = name => String(name || "").trim().replace(/\s+/g, " ").normalize("NFC").toLocaleLowerCase("ru");
  const encoder = new TextEncoder();
  const hashes = new Map();
  function key(name) {
    const normalized = normalize(name);
    if (hashes.has(normalized)) return hashes.get(normalized);
    let hash = 0xcbf29ce484222325n;
    for (const byte of encoder.encode(normalized)) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    if (hashes.size >= 1024) hashes.clear();
    const result = prefix + hash.toString(16);
    hashes.set(normalized,result);
    return result;
  }
  function get(name, peek) {
    const value = peek(key(name));
    return value?.name === normalize(name) && valid(value.color) ? value.color : undefined;
  }
  function set(data, name, color) {
    return valid(color) ? data.set(key(name), { name: normalize(name), color }) : data.remove(key(name));
  }
  window.HubActivityColors = { prefix, get, set, clear: () => hashes.clear() };
})();
