// Поиск по названиям элементов, без содержимого полей.
export function settingsSearch(root) {
  const input=root.querySelector("#settings-find");
  const results=root.querySelector("#settings-matches");
  input.oninput=()=>{
    results.replaceChildren();
    const q=input.value.trim().toLocaleLowerCase("ru");
    if (!q) return;
    const seen=new Set();
    for (const target of root.querySelectorAll("h2,summary,label,button")) {
      if (target.closest(".settings-side") || results.contains(target) || target.closest("[hidden]") || target.contains(input)) continue;
      const name=(target.getAttribute("aria-label") || target.querySelector(".hub-label")?.textContent ||
        target.innerText || target.textContent).trim().replace(/\s+/g," ");
      if (!name.toLocaleLowerCase("ru").includes(q) || seen.has(name)) continue;
      seen.add(name);
      const button=document.createElement("button");
      button.type="button";button.className="hub-btn hub-btn--sm";button.textContent=name.slice(0,72);
      button.onclick=()=>{
        for(let node=target;node;node=node.parentElement) if(node.tagName==="DETAILS") node.open=true;
        if(target.tagName==="SUMMARY") target.parentElement.open=true;
        const focus=target.control || target;
        if (focus.tabIndex<0) focus.tabIndex=-1;
        focus.focus({preventScroll:true});
        results.replaceChildren();input.value="";
        target.scrollIntoView({block:"center"});
      };
      results.append(button);
      if(seen.size===12) break;
    }
    if (!seen.size) results.textContent="Совпадений нет. Попробуйте другое слово.";
  };
  input.onkeydown=e=>{
    if(e.key==="Enter") {e.preventDefault();results.querySelector("button")?.click();}
    if(e.key==="Escape" && input.value){e.stopPropagation();input.value="";input.oninput();}
  };
}

// Keep section links in step with platform-specific and asynchronous panels.
export function settingsNavigation(root) {
  const body=root.querySelector(".settings-content");
  const nav=root.querySelector("#settings-sections"), jump=root.querySelector("#settings-jump");
  const names={"settings-layout":"Интерфейс","settings-devtools":"Разработка","settings-updates":"Обновления"};
  let sections=[], current="", pending=false;
  function highlight(){
    pending=false;
    if(!body.isConnected || root.hidden)return;
    const top=root.getBoundingClientRect().top+root.clientHeight*.16;
    const last=root.scrollTop+root.clientHeight>=root.scrollHeight-2;
    const active=last?sections.at(-1):sections.findLast(node=>node.getBoundingClientRect().top<=top)||sections[0];
    if(!active||active.id===current)return;
    current=active.id;
    jump.value=current;
    for(const item of nav.children){
      if(item.dataset.section===current)item.setAttribute("aria-current","location");
      else item.removeAttribute("aria-current");
    }
  }
  function visit(id){
    const target=sections.find(node=>node.id===id);
    if(!target)return;
    const title=target.querySelector("h2");
    title.tabIndex=-1;
    title.focus({preventScroll:true});
    target.scrollIntoView({block:"start"});
  }
  function rebuild(){
    const next=[...body.querySelectorAll("section.shell-section[id]")].filter(node=>!node.hidden&&node.querySelector("h2"));
    if(next.length===sections.length&&next.every((node,i)=>node===sections[i]))return;
    current="";sections=next;
    nav.replaceChildren();jump.replaceChildren();
    for(const node of sections){
      const label=names[node.id]||node.querySelector("h2").textContent.trim();
      const b=document.createElement("button");
      b.type="button";b.dataset.section=node.id;
      b.className="hub-btn hub-btn--sm hub-btn--quiet";
      b.textContent=label;b.onclick=()=>visit(node.id);
      nav.append(b);jump.add(new Option(label,node.id));
    }
    highlight();
  }
  const observer=new MutationObserver(rebuild);
  observer.observe(body,{childList:true});
  observer.observe(root.querySelector("#settings-sync"),{childList:true});
  for(const node of body.querySelectorAll("#settings-pc,#settings-updates"))observer.observe(node,{attributes:true,attributeFilter:["hidden"],childList:true});
  jump.onchange=()=>visit(jump.value);
  root.onscroll=()=>{if(!pending){pending=true;requestAnimationFrame(highlight);}};
  rebuild();
}
