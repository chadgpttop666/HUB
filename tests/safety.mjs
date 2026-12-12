import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
const server=spawn(process.execPath,["scripts/dev-server.mjs"],{env:{...process.env,PORT:"6359"}});
await once(server.stdout,"data");
let browser;
try {
  browser=await chromium.launch();
  const page=await browser.newPage();
  page.setDefaultTimeout(6000);
  await page.goto("http://localhost:6359");
  const results=await page.evaluate(async () => {
    const {makePair,readPair,showPair}=await import("/js/pairing.js");
    const {diagnostics,recordFailure}=await import("/js/diagnostics.js");
    const sample={clientId:"test.apps.googleusercontent.com",clientSecret:"test-token",token:"forbidden"};
    const panel=document.createElement("section");document.body.append(panel);
    await showPair(panel,sample);
    const canvas=panel.querySelector("canvas");
    const {default:scan}=await import("/js/jsqr.js");
    const qr=scan(canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height).data;
    panel.querySelector("button").click();
    const code=panel.querySelector('[role="status"]').textContent;
    const good=await readPair(qr,code);
    const expired=await makePair(sample,Date.now()-400000);
    const failed=await Promise.all([[expired.qr,expired.code],["hub-drive-9."+qr,code],[qr,code.slice(1)],[qr.slice(0,-5),code]]
      .map(args=>readPair(...args).then(()=>false,()=>true)));
    const mock={state:"error",lastAttempt:123,problem:{kind:"my-secret",message:"test-token"},path:"/private/title",pending:3,transfer:{attachment:"mail@example.com"}};
    recordFailure(mock);
    recordFailure({...mock,lastAttempt:124,problem:{code:"space",kind:"error"}});
    return {good,failed,log:diagnostics(mock),plain:qr.includes("test-token")||qr.includes(code)};
  });
  assert.deepEqual(results.good,{clientId:"test.apps.googleusercontent.com",clientSecret:"test-token"});
  assert(results.failed.every(Boolean) && !results.plain);
  assert(!/my-secret|test-token|private|title|@/.test(results.log));
  assert.equal(JSON.parse(results.log).errors[0].kind,"other");
  assert.equal(JSON.parse(results.log).errors[1].kind,"space");
  await page.getByRole("button",{name:/Подключить к существующему/}).click();
  await page.locator("[data-scan]").click();
  await page.getByText(/Камера недоступна/).waitFor();
  assert.equal(await page.locator("#gc-id").inputValue(),"");
  await page.addInitScript(()=>{window.__TAURI__={event:{listen:async()=>{}},core:{invoke:async cmd=>cmd==="hub_status"?{profileError:"Ошибка чтения",platform:"pc"}:undefined}};});
  await page.reload();
  await page.getByText("Не удалось открыть Хаб").waitFor();
  assert.equal(await page.locator("[data-choose]").count(),0);
  console.log("Профиль, QR, отказ камеры и обезличивание проверены");
} finally { await browser?.close();server.kill(); }
