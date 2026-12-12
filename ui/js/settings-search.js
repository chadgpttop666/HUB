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
      if (results.contains(target) || target.closest("[hidden]") || target.contains(input)) continue;
      const name=(target.getAttribute("aria-label") || target.querySelector(".hub-label")?.textContent ||
        target.innerText || target.textContent).trim().replace(/\s+/g," ");
      if (!name.toLocaleLowerCase("ru").includes(q) || seen.has(name)) continue;
      seen.add(name);
      const button=document.createElement("button");
      button.type="button";button.className="hub-btn hub-btn--sm";button.textContent=name.slice(0,90);
      button.onclick=()=>{
        for(let node=target;node;node=node.parentElement) if(node.tagName==="DETAILS") node.open=true;
        if(target.tagName==="SUMMARY") target.parentElement.open=true;
        const focus=target.control || target;
        if (focus.tabIndex<0) focus.tabIndex=-1;
        focus.focus({preventScroll:true});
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
