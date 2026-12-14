const $=q=>document.querySelector(q);
window.HubUI.icons(document.body);
if(new URLSearchParams(location.search).get("source")==="app")$("h1").textContent="Напоминание приложения";
$("time").textContent=new Date().toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"});
async function answer(snooze){
  if(!window.__TAURI__)return;
  try{
    await window.__TAURI__.core.invoke("alarm_answer",{snooze});
    for(const b of document.querySelectorAll("button"))b.disabled=true;
  }catch{$("h1").textContent="Повторите действие или закройте окно";}
}
$("#stop").onclick=()=>answer(false);
$("#later").onclick=()=>answer(true);
document.onkeydown=e=>{if(e.key==="Escape")answer(false);};
