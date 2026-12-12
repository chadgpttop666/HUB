import {core,inTauri} from "./core.js";

let external=0;
export function phoneLifecycle({ready,lock,show,report}) {
  if (!inTauri || document.documentElement.dataset.platform!=="phone") return;
  for (const name of ["driveAuthorize","updateInstall","backupExport","backupRestore","pickFolder","pickPackage","saveExport"]) {
    const fn=core[name];
    if (fn) core[name]=async (...args)=>{
      external++;
      try { return await fn.apply(core,args); }
      finally { external--; }
    };
  }
  let picking=false;
  document.addEventListener("click",event=>{
    const file=event.target.closest?.('input[type="file"]');
    if (!file) return;
    picking=true;
    const finish=()=>{picking=false;};
    file.addEventListener("change",finish,{once:true});
    file.addEventListener("cancel",finish,{once:true});
    setTimeout(finish,60000);
  },true);
  let pending=false;
  async function check() {
    if (!ready() || pending || document.hidden) return;
    pending=true;
    try {
      const item=await core.phone("share");
      if (ready() && !document.hidden && item?.receipt && await show(item)) {
        await core.phone("shareDone",item.receipt);
        setTimeout(check,0);
      }
    } catch (error) {if (ready()) report(String(error));}
    finally {pending=false;}
  }
  document.addEventListener("visibilitychange",()=>{
    if (!document.hidden) { picking=false;void check(); }
    else if (!external && !picking && ready() && localStorage.getItem("hub:lock-background")==="yes") void lock();
  });
  window.addEventListener("focus",check);
  window.addEventListener("hub-ready",check);
}
export function phoneOptions(panel,optional) {
  if (!inTauri || document.documentElement.dataset.platform!=="phone") return;
  const section=panel.querySelector("#security");
  const field=document.createElement("div");
  field.innerHTML=`<label class="hub-check"><input type="checkbox" data-preview> Скрывать окно в обзоре приложений и запрещать снимки экрана</label>
    ${optional?"":`<label class="hub-check"><input type="checkbox" data-background> Запирать при сворачивании</label>
    <form><label class="hub-field">Для включения биометрии подтвердите пароль Хаба<input type="password" class="hub-input" autocomplete="current-password" required></label>
    <button class="hub-btn" type="submit">Включить биометрию</button>
    <button class="hub-btn" type="button">Отключить биометрию</button></form>`}
    <p role="status"></p><p class="hub-hint">Для напоминаний разрешите уведомления в настройках Android → Приложения → Хаб. Для точных сигналов откройте Специальный доступ → Будильники и напоминания. После принудительной остановки снова откройте Хаб. Энергосбережение может задерживать уведомления.</p>`;
  section.append(field);
  const preview=field.querySelector("[data-preview]"),msg=field.querySelector("p");
  preview.checked=localStorage.getItem("hub:preview")!=="show";
  preview.onchange=async()=>{
    try {
      await core.phone("preview",preview.checked?"on":"off");
      localStorage.setItem("hub:preview",preview.checked?"hide":"show");
    } catch (err) { preview.checked=!preview.checked;msg.textContent=String(err); }
  };
  if (optional) return;
  const bg=field.querySelector("[data-background]");
  bg.checked=localStorage.getItem("hub:lock-background")==="yes";
  bg.onchange=()=>localStorage.setItem("hub:lock-background",bg.checked?"yes":"no");
  const form=field.querySelector("form");
  form.onsubmit=async e=>{
    e.preventDefault();
    const input=form.querySelector("input"),pw=input.value; input.value="";
    try {await core.phone("enable",pw);msg.textContent="Вход по биометрии включён. Пароль остаётся доступен.";}
    catch (err) {msg.textContent=String(err);}
  };
  form.querySelector('[type="button"]').onclick=async()=>{
    try {await core.phone("disable");msg.textContent="Биометрия отключена";}
    catch (err) {msg.textContent=String(err);}
  };
}
