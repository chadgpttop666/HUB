"use strict";

(() => {
  const prefix = "activity-colors/";
  const valid = color => typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color);
  const normalize = name => String(name || "").trim().replace(/\s+/g, " ").normalize("NFC").toLocaleLowerCase("ru");
  function key(name) {
    let hash = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(normalize(name))) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    return prefix + hash.toString(16);
  }
  function get(name, peek) {
    const value = peek(key(name));
    return value?.name === normalize(name) && valid(value.color) ? value.color : undefined;
  }
  function set(data, name, color) {
    return valid(color) ? data.set(key(name), { name: normalize(name), color }) : data.remove(key(name));
  }
  window.HubActivityColors = { prefix, get, set };
})();
