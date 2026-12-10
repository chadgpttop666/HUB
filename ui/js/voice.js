const maxBytes = 8 * 1024 * 1024;
const maxMs = 180_000;
const audioTypes = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"];
const extension = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg" };

export function audioFormat(type) {
  const clean = typeof type === "string" ? type.split(";")[0].toLowerCase() : "";
  return Object.hasOwn(extension, clean) ? clean : "";
}

export async function voiceBlob(file) {
  const type = audioFormat(file.type);
  if (!type || file.size < 12 || file.size > maxBytes) throw Error("Аудиофайл повреждён или слишком велик");
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const magic = type === "audio/webm" ? bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
    : new TextDecoder().decode(bytes.slice(type === "audio/mp4" ? 4 : 0, type === "audio/mp4" ? 8 : 4)) === (type === "audio/mp4" ? "ftyp" : "OggS");
  if (!magic) throw Error("Формат аудио не совпадает с файлом");
  return new Blob([file], { type });
}

export function createVoiceCapture({ container, unlocked, save, requestMicrophone = async () => {} }) {
  const dialog = document.createElement("dialog");
  dialog.className = "hub-dialog voice-dialog";
  dialog.setAttribute("aria-labelledby", "voice-title");
  dialog.innerHTML = `<form>
    <h2 class="hub-dialog__title" id="voice-title">Голосовая запись</h2>
    <p class="hub-hint" data-voice-error role="status"></p>
    <p class="voice-clock" aria-label="Длительность записи" hidden></p>
    <audio controls preload="metadata" hidden></audio>
    <label class="hub-field" hidden><span class="hub-label">Добавить текст</span>
      <textarea class="hub-textarea" name="text" rows="3" maxlength="4000"></textarea></label>
    <div class="hub-dialog__actions">
      <button class="hub-btn hub-btn--quiet" type="button" data-voice="cancel">Отмена</button>
      <button class="hub-btn" type="button" data-voice="stop" hidden>Остановить</button>
      <button class="hub-btn hub-btn--primary" type="submit" hidden>Сохранить в Корзину</button>
    </div>
  </form>`;
  container.append(dialog);
  const form = dialog.querySelector("form"), audio = dialog.querySelector("audio");
  const clock = dialog.querySelector(".voice-clock"), error = dialog.querySelector("[data-voice-error]");
  const stop = form.querySelector('[data-voice="stop"]'), submit = form.querySelector("[type=submit]");
  let session, stream, file, url, starting = false, saving = false;

  function clearAudio() {
    audio.pause();
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    audio.removeAttribute("src");
    audio.hidden = true;
  }
  function reset() {
    const active = session;
    session = undefined;
    if (active) {
      clearInterval(active.interval);
      if (active.recorder.state !== "inactive") active.recorder.stop();
    }
    for (const track of stream?.getTracks() || []) track.stop();
    stream = undefined;
    file = undefined;
    clearAudio();
    form.reset();
    form.elements.text.closest("label").hidden = stop.hidden = submit.hidden = clock.hidden = true;
  }

  function tick(active) {
    const seconds = Math.floor((performance.now() - active.start) / 1000);
    clock.textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
    if (seconds * 1000 >= maxMs && active.recorder.state !== "inactive") active.recorder.stop();
  }

  async function finalize(active) {
    clearInterval(active.interval);
    const durationMs = Math.max(1, Math.min(maxMs, Math.round(performance.now() - active.start)));
    for (const track of active.stream.getTracks()) track.stop();
    if (session !== active || !dialog.open || !unlocked()) return;
    stop.hidden = true;
    try {
      const type = audioFormat(active.recorder.mimeType || active.chunks[0]?.type);
      const blob = await voiceBlob(new Blob(active.chunks, { type }));
      if (session !== active || !dialog.open || !unlocked()) return;
      const name = "Голосовая запись." + extension[type];
      file = { durationMs, value: new File([blob], name, { type }) };
      url = URL.createObjectURL(blob);
      audio.src = url;
      audio.hidden = false;
      form.elements.text.closest("label").hidden = submit.hidden = false;
      if (!error.textContent) error.textContent = "Прослушайте запись перед сохранением.";
    } catch (problem) {
      if (session === active) error.textContent = problem.message;
    } finally { active.chunks.length = 0; }
  }

  async function open() {
    if (!unlocked() || dialog.open || starting) return;
    reset();
    error.textContent = "Разрешите доступ к микрофону.";
    dialog.showModal();
    starting = true;
    try {
      const type = audioTypes.find(value => globalThis.MediaRecorder?.isTypeSupported(value));
      if (!navigator.mediaDevices?.getUserMedia || !type) throw Error("Запись с микрофона недоступна на этом устройстве");
      await requestMicrophone();
      if (!unlocked() || !dialog.open) return;
      const source = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!unlocked() || !dialog.open || document.hidden) { source.getTracks().forEach(track => track.stop()); return; }
      stream = source;
      const recorder = new MediaRecorder(source, { mimeType: type, audioBitsPerSecond: 56_000 });
      const active = { recorder, stream: source, chunks: [], size: 0, start: performance.now(), interval: 0 };
      session = active;
      recorder.ondataavailable = ({ data }) => {
        if (session !== active || !data.size) return;
        active.size += data.size;
        if (active.size <= maxBytes) active.chunks.push(data);
        else if (recorder.state !== "inactive") recorder.stop();
      };
      recorder.onstop = () => void finalize(active);
      recorder.onerror = () => { error.textContent = "Запись прервана."; };
      source.getAudioTracks().forEach(track => track.addEventListener("ended", () => {
        if (recorder.state !== "inactive") recorder.stop();
      }, { once: true }));
      recorder.start(500);
      active.interval = setInterval(() => tick(active), 250);
      error.textContent = "Запись идёт.";
      clock.hidden = stop.hidden = false;
      tick(active);
    } catch (problem) {
      reset();
      if (dialog.open) error.textContent = problem.name === "NotAllowedError" ? "Доступ к микрофону запрещён." : problem.message;
    } finally { starting = false; }
  }

  function stopRecording() {
    if (session && session.recorder.state !== "inactive") {
      error.textContent = "";
      session.recorder.stop();
    }
  }
  stop.onclick = stopRecording;
  form.querySelector('[data-voice="cancel"]').onclick = () => { if (!saving) dialog.close(); };
  form.onsubmit = async event => {
    event.preventDefault();
    if (!file || !unlocked() || saving) return;
    saving = submit.disabled = true;
    try { await save(form.elements.text.value, file); dialog.close(); }
    catch (problem) { error.textContent = problem.message; }
    finally { saving = submit.disabled = false; }
  };
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopRecording(); });
  dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });
  dialog.addEventListener("close", reset);
  return { open, lock() { reset(); if (dialog.open) dialog.close(); } };
}
