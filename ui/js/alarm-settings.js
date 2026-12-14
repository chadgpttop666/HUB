import {core,inTauri} from "./core.js";

const rate=22050;
let demoTone="";
async function tone(action,pcm){
  if(inTauri)return window.__TAURI__.core.invoke("alarm_tone",{action,pcm});
  if(action==="read")return demoTone;
  demoTone=pcm||"";
}
function encode(data){
  let raw="";
  for(let i=0;i<data.length;i+=16384)raw+=String.fromCharCode(...data.subarray(i,i+16384));
  return btoa(raw);
}
function chime(notes){
  const output=new Float32Array(rate*5);
  for(const [index,note] of notes.entries()){
    const start=Math.floor(index*rate*.55);
    for(let i=start;i<output.length;i++){
      const t=(i-start)/rate,phase=2*Math.PI*note*t;
      output[i]+=.45*Math.min(1,t*80)*Math.exp(-2.6*t)*(Math.sin(phase)+.22*Math.sin(2*phase));
    }
  }
  return output;
}
export function alarmSettings(root,phone){
  root.innerHTML=`<h2 class="hub-section-title">Будильник</h2>
    <p class="hub-hint">Одна мелодия для всех будильников на этом устройстве. В календаре выберите напоминание «Будильник».</p>
    <div class="hub-btn-row">
      <button class="hub-btn" data-preset="dawn">Рассвет</button>
      <button class="hub-btn" data-preset="bells">Перезвон</button>
      <button class="hub-btn" data-file>Своя мелодия</button>
      <input type="file" accept="audio/*" hidden>
      <button class="hub-btn hub-btn--quiet" data-listen>Послушать</button>
    </div>
    <p class="hub-hint">Первые 60 секунд · до 20 МБ. Для звонка при блокировке фрагмент хранится отдельно от зашифрованного профиля. ${phone?"Показ поверх других окон зависит от разрешений Android.":"На Windows оставьте Хаб открытым или в трее."}</p>
    <p role="status"></p>
    <div class="hub-btn-row"><button class="hub-btn hub-btn--primary" data-save disabled>Сохранить мелодию</button>
      <button class="hub-btn hub-btn--quiet" data-reset>Системный звук</button>
      ${phone?'<button class="hub-btn" data-overlay>Полноэкранный сигнал</button>':""}
    </div>`;
  const $=q=>root.querySelector(q), status=$("[role=status]"),save=$("[data-save]"),listen=$("[data-listen]");
  let pending,player,rev=0;
  function stop(){
    if(player){player.stop();player.context.close();player=null;}
    listen.textContent="Послушать";
  }
  const observer=new MutationObserver(()=>{
    if(!root.isConnected||root.closest("[hidden]")){rev++;stop();observer.disconnect();}
  });
  observer.observe(root.closest("#settings"),{attributes:true,childList:true});
  async function run(fn){
    const id=++rev;stop();
    try{await fn(()=>rev===id&&root.isConnected);}
    catch(e){if(id===rev)status.textContent="Не удалось обработать мелодию. "+(e.message||e);}
  }
  function play(ctx,buf){
    player=ctx.createBufferSource();player.buffer=buf;player.connect(ctx.destination);
    const current=player;player.onended=()=>{if(current===player)stop();};
    player.start(0,0,Math.min(10,buf.duration));listen.textContent="Остановить";
  }
  function choose(samples,name){
    const pcm=Int16Array.from(samples,v=>Math.round(Math.max(-1,Math.min(1,v))*32767));
    if(pcm.length<rate/10||!pcm.some(Boolean))throw Error("Выберите непустую запись.");
    pending=encode(new Uint8Array(pcm.buffer));
    save.disabled=false;status.textContent=name+" · "+Math.ceil(samples.length/rate)+" с. Нажмите «Сохранить мелодию».";
  }
  for(const b of root.querySelectorAll("[data-preset]"))b.onclick=()=>run(()=>{
    choose(chime(b.dataset.preset==="dawn"?[392,494,587,784]:[659,880,659,988,880]),b.textContent);
    listen.click();
  });
  $("input").onchange=e=>run(async active=>{
    const f=e.target.files[0];e.target.value="";if(!f)return;
    pending=null;save.disabled=true;
    if(f.size>20*1024*1024)throw Error("Выберите файл до 20 МБ.");
    const ctx=new OfflineAudioContext(1,rate*60,rate);
    const decoded=await ctx.decodeAudioData(await f.arrayBuffer());
    if(!active())return;
    const source=ctx.createBufferSource();source.buffer=decoded;source.connect(ctx.destination);source.start();
    const output=await ctx.startRendering();
    if(active())choose(output.getChannelData(0).subarray(0,decoded.length),f.name);
  });
  $("[data-file]").onclick=()=>$("input").click();
  listen.onclick=()=>player?stop():run(async active=>{
    const ctx=new AudioContext();
    try{
      const data=pending||await tone("read");
      if(!data){status.textContent="Выбран системный сигнал. Можно выбрать другую мелодию.";return;}
      const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
      let buf;
      if(pending||!inTauri){
        const samples=new Int16Array(bytes.buffer);
        buf=ctx.createBuffer(1,samples.length,rate);buf.copyToChannel(Float32Array.from(samples,n=>n/32768),0);
      }else buf=await ctx.decodeAudioData(bytes.buffer);
      if(active())play(ctx,buf);
    }finally{if(player?.context!==ctx)ctx.close();}
  });
  function commit(reset){
    run(async active=>{
      await tone(reset?"reset":"save",reset?null:pending);
      if(!active())return;
      pending=null;save.disabled=true;
      status.textContent=reset?"Выбран системный сигнал.":inTauri?"Мелодия сохранена.":"Мелодия сохранена до перезагрузки демо.";
    });
  }
  save.onclick=()=>commit(false);
  $("[data-reset]").onclick=()=>commit(true);
  if(phone)$("[data-overlay]").onclick=()=>run(async()=>{
    await core.calendarPermissions("fullscreen");
    status.textContent="На Android 14 и новее разрешите полноэкранные уведомления для Хаба.";
  });
}
