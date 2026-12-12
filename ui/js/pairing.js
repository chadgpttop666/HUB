import { core, inTauri } from "./core.js";

const lifetime = 5 * 60_000;
const prefix = "hub-drive-1.";
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
function decode(text) {
  if (!/^[\w-]+$/.test(text)) throw Error("Проверьте код");
  return Uint8Array.from(atob(text.replaceAll("-","+").replaceAll("_","/")), c => c.charCodeAt(0));
}
const keyFor = bytes => crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt","decrypt"]);
function validate({clientId, clientSecret}) {
  if (typeof clientId !== "string" || !/^[\w.-]{1,200}\.apps\.googleusercontent\.com$/.test(clientId)
      || typeof clientSecret !== "string" || !/^[\x21-\x7e]{1,256}$/.test(clientSecret)) throw Error("Проверьте данные OAuth-клиента");
  return {clientId, clientSecret};
}

export async function makePair(client, now = Date.now()) {
  const secret = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = JSON.stringify({ ...validate(client), issued: now });
  const result = await crypto.subtle.encrypt({name:"AES-GCM",iv}, await keyFor(secret), new TextEncoder().encode(plain));
  return {code:encode(secret), qr:prefix + encode(iv) + "." + encode(new Uint8Array(result))};
}
export async function readPair(qr, code, now = Date.now()) {
  if (qr.length > 1200 || !qr.startsWith(prefix) || !/^[\w-]{22}$/.test(code)) throw Error("Проверьте QR и код");
  const parts = qr.slice(prefix.length).split(".");
  if (parts.length !== 2 || parts[0].length !== 16) throw Error("Неверный формат QR");
  const bytes = await crypto.subtle.decrypt({name:"AES-GCM",iv:decode(parts[0])},await keyFor(decode(code)),decode(parts[1]));
  const data = JSON.parse(new TextDecoder().decode(bytes));
  if (!Number.isSafeInteger(data.issued) || now < data.issued || now - data.issued >= lifetime)
    throw Error("Срок действия истёк. Создайте новый QR и проверьте часы устройств");
  return validate(data);
}

export async function showPair(parent, client) {
  const [{default: qrcode}, pair] = await Promise.all([import("./qrcode.js"), makePair(client)]);
  if (!parent.isConnected) return;
  const qr = qrcode(0,"M");
  qr.addData(pair.qr);
  qr.make();
  const panel = document.createElement("section");
  panel.innerHTML = `<p>Отсканируйте QR на телефоне. Он действует 5 минут.</p>
    <canvas aria-label="Зашифрованные настройки Google Drive"></canvas>
    <button class="hub-btn" type="button">Скрыть QR и показать отдельный код</button>
    <p role="status"></p>`;
  parent.replaceChildren(panel);
  const canvas = panel.querySelector("canvas");
  canvas.style.maxWidth = "100%";
  canvas.width = canvas.height = (qr.getModuleCount()+8)*5;
  // QR требует тихого поля, включая тёмную тему.
  const ctx=canvas.getContext("2d");
  ctx.fillStyle="white"; ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.fillStyle="black";
  for(let r=0;r<qr.getModuleCount();r++) for(let c=0;c<qr.getModuleCount();c++)
    if(qr.isDark(r,c)) ctx.fillRect((c+4)*5,(r+4)*5,5,5);
  panel.querySelector("button").onclick = event => {
    canvas.remove();
    event.currentTarget.remove();
    panel.querySelector("p").textContent = "Введите код на телефоне. Не пересылайте его вместе с QR.";
    panel.querySelector('[role="status"]').textContent = pair.code;
  };
  const timer = setTimeout(()=> { panel.textContent = "Создайте новый QR"; },lifetime);
  parent.closest("dialog")?.addEventListener("close",()=>{clearTimeout(timer); panel.remove();},{once:true});
}

// Кадры существуют только в памяти, камера выключается до ввода второго фактора.
export async function scanPair(panel) {
  let stream;
  const video = document.createElement("video");
  video.muted=true; video.playsInline=true; video.style.maxWidth="100%";
  panel.append(video);
  try {
    if (inTauri && document.documentElement.dataset.platform==="phone") await core.requestCamera();
    const { default: jsQR } = await import("./jsqr.js");
    stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:"environment"}},audio:false});
    if(!panel.isConnected) return;
    video.srcObject=stream;
    await video.play();
    const frame=document.createElement("canvas");
    const scale=Math.min(1,900/Math.max(video.videoWidth,video.videoHeight));
    frame.width=video.videoWidth*scale; frame.height=video.videoHeight*scale;
    const ctx=frame.getContext("2d",{willReadFrequently:true});
    const until=Date.now()+60000;
    while(panel.isConnected && !document.hidden && Date.now()<until) {
      ctx.drawImage(video,0,0,frame.width,frame.height);
      const found=jsQR(ctx.getImageData(0,0,frame.width,frame.height).data,frame.width,frame.height);
      if(found?.data.startsWith(prefix)) return found.data;
      await new Promise(resolve=>void setTimeout(resolve,200));
    }
  } finally {stream?.getTracks().forEach(track=>track.stop());video.srcObject=null;video.remove();}
}

export function bindScanner(el) {
  const btn=el.querySelector("[data-scan]");
  if (!btn) return;
  const panel=btn.nextElementSibling;
  btn.onclick=async()=>{
    btn.disabled=true;
    panel.textContent="Наведите камеру на QR. Для отмены вернитесь назад.";
    try {
      const qr=await scanPair(panel);
      if(!qr) {panel.textContent="Сканирование остановлено";return;}
      panel.innerHTML=`<label class="hub-field">Скройте QR на ПК и введите отдельный код<input type="password" class="hub-input" autocomplete="off"></label>
        <button type="button" class="hub-btn">Применить код</button><span role="alert"></span>`;
      const input=panel.querySelector("input");
      panel.querySelector("button").onclick=async()=>{
        try {
          const pair=await readPair(qr,input.value.trim());
          if(!panel.isConnected || el.querySelector("#gc-id").readOnly) return;
          el.querySelector("#gc-id").value=pair.clientId;
          el.querySelector("#gc-secret").value=pair.clientSecret;
          el.querySelector("#gc-id").dispatchEvent(new Event("input",{bubbles:true}));
          panel.textContent="Проверьте Client ID и войдите в Google самостоятельно";
        } catch { panel.querySelector("span").textContent="Код неверный или устарел. Создайте новую пару."; }
      };
    } catch { panel.textContent="Камера недоступна. Введите Client ID и Client Secret вручную."; }
    finally {btn.disabled=false;}
  };
}
