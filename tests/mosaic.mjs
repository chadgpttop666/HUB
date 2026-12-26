import assert from "node:assert/strict";
import { chromium } from "playwright";
import { spawn } from "node:child_process";
const port = 8100 + (process.pid % 1000);
const server = spawn(process.execPath, ["scripts/dev-server.mjs"], {
  env: { ...process.env, PORT: String(port) },
  stdio: ["ignore", "pipe", "inherit"],
});
let browser;
try {
  for await (const line of server.stdout) if (line.toString().includes("http://localhost:")) break;
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1360, height: 1380 } });
  const errors = [];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e);
  });
  page.setDefaultTimeout(14000);
  await page.addInitScript(() => {
    if (top === window) {
      localStorage.setItem("hubdev-keys", "mosaic");
      localStorage.setItem("hubdev-device-entry", "mosaic");
    }
  });
  await page.goto("http://localhost:" + port);
  const w = (name) => page.locator('[data-widget="' + name + '"]');
  const dialog = page.locator(".mw-dialog");
  const save = () => dialog.locator(".hub-btn--primary").click();
  const shot = async (name) => {
    await page.waitForTimeout(380);
    await page.screenshot({ path: "tests/out/mosaic-" + name + ".png", animations: "disabled", caret: "hide" });
  };
  await w("edit").waitFor();
  await page.evaluate(async () => {
    const { core } = window.__hubShell;
    for (const text of ["Подготовить доклад", "Прочитать статью"])
      await core.set("nine-lists", "records/" + text.length, {
        id: String(text.length),
        text,
        list: "backlog",
        created: new Date().toISOString(),
        tags: [],
      });
  });
  await page.click("[data-act=expand-apps]");
  await shot("initial");
  await w("backlog").click();
  assert.equal(await dialog.locator(".mw-choices input").count(), 2);
  for (const item of await dialog.locator(".mw-choices input").all()) await item.check();
  await save();
  await w("done").first().waitFor();
  await w("done").first().click();
  await page.waitForFunction(
    async () =>
      Object.values((await window.__hubShell.core.dump("nine-lists", "records")).json).filter(
        (r) => r.list === "done",
      ).length === 1,
  );
  await w("play").first().click();
  await w("stop").waitFor();
  assert(
    await page.evaluate(async () => {
      const { core } = window.__hubShell;
      const records = Object.values((await core.dump("chronos", "records")).json);
      const tasks = Object.values((await core.dump("nine-lists", "records")).json);
      return (
        tasks.length === 2 &&
        tasks.some((t) => t.id === records[0].taskId && t.list === "backlog") &&
        !Object.keys((await core.dump("calendar", "events")).json).length
      );
    }),
  );
  await w("event").last().click();
  await dialog.locator("[name=title]").fill("Семинар");
  await dialog.locator("[name=time]").fill("18:00");
  await save();
  await w("event").filter({ hasText: "Семинар" }).waitFor();
  for (const theme of ["forest", "mist", "solid", "empire", "marble"]) {
    await page.evaluate((t) => window.__hubShell.state.setLocal("theme", t), theme);
    await page.evaluate(() => (document.querySelector("#screen-today").scrollTop = 0));
    await shot(theme);
    assert(await page.locator("#screen-today").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }
  await w("stop").click();
  await w("start").waitFor();
  await w("note").click();
  await dialog.locator("textarea").fill("Конспект занятия");
  await save();
  await w("knowledge").filter({ hasText: "Конспект занятия" }).waitFor();
  await w("edit").click();
  await shot("editor");
  await dialog.locator("[data-show]").first().uncheck();
  await dialog.locator("[data-cancel]").click();
  assert(await page.locator("[data-card=inbox]").isVisible());
  await w("edit").click();
  await dialog.locator(".mw-row").filter({ hasText: "Проекты" }).locator("[data-show]").check();
  await page.evaluate(async () => {
    const { core } = window.__hubShell;
    await core.set("nine-lists", "records/p", {
      id: "p",
      text: "Практика",
      nextStep: "Согласовать план",
      list: "projects",
      created: new Date().toISOString(),
      tags: [],
    });
  });
  await dialog.locator("select").first().selectOption("full");
  await save();
  await w("step").click();
  await page.waitForFunction(
    async () => !!(await window.__hubShell.core.get("nine-lists", "records/project-step-p-first"))?.planDate,
  );
  await page.reload();
  await page.waitForSelector("[data-card=inbox][data-size=full]");
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForSelector('[data-card=inbox][data-size="11"]');
  await shot("mobile");
  await page.locator('[data-card="nine-lists"]').scrollIntoViewIfNeeded();
  await shot("mobile-tasks");
  assert(await page.locator("#screen-today").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.evaluate(() => window.__hubShell.state.updateSettings({ homeLayout: "classic" }));
  await page.waitForSelector("#today-cards:not([data-grouped])");
  assert.equal(await page.locator(".mw-body,.mw-tools,[data-act=expand-apps]").count(), 0);
  await shot("classic");
  await page.evaluate(() => window.__hubShell.state.updateSettings({ homeLayout: "grouped" }));
  await w("done").first().waitFor();
  assert.equal(await page.locator('[data-card="nine-lists"]').getByText("Списки", { exact: true }).count(), 1);
  const yesterday = await page.evaluate(async () => {
    const { dayDate, shiftDay } = await import("/js/my-day-data.js");
    return shiftDay(dayDate(), -1);
  });
  await w("new").click();
  await dialog.locator("[name=text]").fill("Вчерашняя задача");
  await dialog.locator("[name=date]").fill(yesterday);
  await save();
  await page.getByText(/Не завершено вчера/).click();
  await w("carry").click();
  await page.locator('[data-card="nine-lists"] .mw-list').getByText("Вчерашняя задача").waitFor();
  await page
    .locator(".mw-list .mw-row")
    .filter({ hasText: "Вчерашняя задача" })
    .locator("[data-widget=remove]")
    .click();
  await page.waitForFunction(async () =>
    Object.values((await window.__hubShell.core.dump("nine-lists", "records")).json).some(
      (r) => r.text === "Вчерашняя задача" && r.planDate === null && r.list === "backlog",
    ),
  );
  assert.deepEqual(errors, []);
  console.log("Мозаика, темы, телефон и классическая раскладка проверены");
} finally {
  await browser?.close();
  server.kill();
}
