# APP_SPEC — как написать приложение для Хаба

Этот файл прикладывается к запросу «сделай мне приложение для…». Он описывает всё, что нужно: формат, функции хаба, оформление, запреты и готовый шаблон, который заведомо работает. Пиши приложение строго по нему.

> Файл собран автоматически (`node scripts/app-spec.mjs`) из дизайн-системы и шаблона `templates/app`. Не правь его руками — правь `docs/app-spec.template.md`.

## Формат пакета и подпись

Для нового приложения укажи `"packageFormat": 1` и `"minHubApi": 2`. Личный ZIP может оставаться неподписанным. Для обновлений от одного автора см. [руководство](docs/extensions-signing.md). Закрытый ключ всегда остаётся у автора вне папки пакета.

## Что такое приложение

Папка (или zip-архив этой папки):

```
notes/
  manifest.json   имя, версия, значок, что принимает из корзины, права
  index.html      само приложение: разметка, стили раскладки, скрипт — можно одним файлом
  …               другие файлы, если нужны (app.js, style.css, картинки) — подключать относительными путями
```

Пользователь перетаскивает папку или zip в окно хаба → видит, что приложение просит → «Установить». Приложение появляется в меню, в разборе корзины (если что-то принимает) и на телефоне.

Хаб открывает `index.html` в песочнице и **сам** подставляет в неё стили и шрифты темы, классы компонентов `hub-*`, помощник `window.HubUI` и `window.hub` (Hub API). Подключать их не нужно и нельзя.

## manifest.json

```json
{{TEMPLATE_MANIFEST}}
```

| поле | обязательно | что значит |
| --- | --- | --- |
| `id` | да | строчные латинские буквы, цифры, `-` `_` `.`; до 64 знаков; не `hub`. По нему хаб хранит данные приложения — менять между версиями нельзя |
| `name` | да | название в меню, на карточке, в разборе корзины |
| `version` | желательно | строка вида `1.0.0`; при обновлении хаб показывает «было → станет» |
| `description` | нет | одна строка: что делает |
| `icon` | нет | имя значка из списка ниже (`list-checks`, `calendar`…) |
| `entry` | нет | страница приложения, по умолчанию `index.html` |
| `card` | нет | `true` — у приложения есть карточка на «Сегодня»; хаб запускает его в фоне при старте |
| `accepts` | нет | что приложение принимает из корзины: `[{ "type": "text", "label": "Заметка в список", "files": true }]`. Указывай `files: true`, если обработчик сохраняет вложения |
| `permissions.network` | нет | адреса `https://…`, куда приложению можно ходить (`fetch`). Без этого интернета нет вовсе |
| `permissions.calendar` | нет | `true` разрешает менять свои события в общем календаре |
| `permissions.reminders` | нет | `true` разрешает планировать напоминания и запрашивать будильники |
| `permissions.files` | нет | `true` разрешает открыть выбор файлов и добавить вложения в Корзину |
| `permissions.metrics` | нет | `true` разрешает публиковать числовые показатели приложения в Статистику |
| `permissions.openApps` | нет | список других приложений, которые можно открыть, например `["calendar"]` |
| `actions` | нет | список экранов, доступных для открытия другим приложением, например `["details"]` |

## Hub API (`window.hub`)

Готов сразу, ждать загрузки не нужно.

### Данные: `hub.data`

Ключ — строка до 400 знаков, `/` делит её на папки; лучше строчными латинскими буквами. Значение — любое JSON-значение или `Blob`/`File`.

```js
await hub.data.set("notes/abc", { text: "Купить хлеб", done: false });
const note = await hub.data.get("notes/abc");     // undefined, если нет
await hub.data.remove("notes/abc");
const keys = await hub.data.keys("notes/");        // ["notes/abc", …]
await hub.data.set("photos/1", file);              // Blob или File
const blob = await hub.data.get("photos/1");
await hub.data.batch([
  { key: "notes/abc", value: { text: "Готово" } },
  { key: "photos/1", value: file },
  { key: "drafts/abc", deleted: true }
]);
const settings = hub.data.peek("settings");        // синхронно, только JSON
```

`hub.data.batch` сохраняет от 1 до 8192 разных ключей одного приложения. На устройстве размер пакета с заголовком и файлами ограничен 144 МиБ. Задайте для каждого ключа либо `value` (включая JSON `null` или Blob), либо `deleted: true`. Дождитесь выполнения промиса. После подтверждения пакет обновляет кэш и вызывает подписчиков один раз с массивом изменений. При ошибке промис отклоняется. Гарантия совместной записи действует локально. На другом устройстве вложения могут появиться позже самой записи.

- В стороннем приложении JSON загружается вместе со страницей. Для чтения вложений используй `await hub.data.get(key)`.
- Данные шифруются и синхронизируются между ПК и телефоном сами.
- **Храни записи отдельными ключами** (`notes/<id>`, `events/<id>`), а не одним большим списком: правки с двух устройств тогда сливаются. Одним ключом — останется только более поздняя правка.
- `localStorage`, `sessionStorage` и `indexedDB` тоже работают (хаб их подменяет), но для нового приложения используй `hub.data`.

В IndexedDB дождись `complete` у транзакции и обработай `abort`. Событие `success` отдельного запроса ещё не подтверждает сохранение. До начала записи `tx.abort()` отменяет правки и изменения вложений. В установленном Хабе транзакция одной базы использует журнал пакетной записи с восстановлением при запуске. Если ядро отклонит запись в `localStorage`, кэш вернётся к последнему подтверждённому значению.

В Hub API 2 подпишись на изменения в своём хранилище, чтобы Хаб обновлял данные без перезагрузки страницы.

```js
const stop = hub.data.watch("notes/", (changes, { source }) => {
  for (const change of changes) updateNote(change.key, change.deleted ? undefined : change.value);
});
// stop() снимает подписку. source — "local" или "external".
```

Изменение файла содержит `blob: { type, size }`. Получи содержимое через `await hub.data.get(key)`. Для удаления приходит `deleted: true`, для JSON — `value`. Пустой префикс подписывает на всё пространство. Начальное состояние читай через `keys`, `get` или `peek`.

При отложенной записи зарегистрируйте обработчик `hub.on("app.beforeLock", async () => { await saveDrafts(); })`. Он должен дождаться текущей записи и сохранить оставшиеся правки. При ошибке отклоните промис. Хаб скрывает интерфейс сразу и ждёт все приложения до пяти секунд. После ошибки или тайм-аута Хаб блокируется и предупреждает пользователя при следующем входе. Сохраняйте изменения и во время работы приложения.

### Корзина: `hub.inbox`

```js
await hub.inbox.add("Купить книгу #чтение");       // положить мысль в корзину (#слово — метка)

hub.inbox.onItem(async (item, { type, label }) => {
  const attachments = [];
  for (const [i, file] of (item.files || []).entries()) {
    const key = `attachments/${item.id}/${i}`;
    await hub.data.set(key, file);
    attachments.push({ key, name: file.name });
  }
  await hub.data.set(`notes/${item.id}`, { text: item.text, attachments });
  // вернуть false или бросить ошибку — элемент вернётся в корзину
});
```

Регистрируй `onItem` при запуске. Запись содержит `id`, `text`, `created` в ISO-формате, `device`, `tags` и, если есть вложения, `files` с объектами `File`. Используй устойчивый ключ из `item.id`, чтобы повторная доставка на другом устройстве обновляла ту же запись.

### Календарь, напоминания, файлы и переходы

Методы `hub.calendar.range`, `hub.chronos.journal` и `hub.chronos.suggest` доступны только соответствующим встроенным приложениям. Расширения управляют своими событиями через публичные методы ниже.

```js
const event = await hub.calendar.upsert("seminar-1", {
  title: "Семинар", date: "2027-02-15", time: "15:00", endTime: "16:30",
  category: "study", reminder: { kind: "normal", minutes: 15 },
});
await hub.calendar.upsert("seminar-1", { note: "Аудитория 203" });
const saved = await hub.calendar.get("seminar-1");
await hub.calendar.upsert("seminar-1", { reminder: null });
// await hub.calendar.remove("seminar-1");

await hub.reminders.schedule("stretch", { at: Date.now() + 30 * 60_000, kind: "silent" });
await hub.reminders.cancel("stretch");

// Вызывай из видимого приложения. При отмене выбора вернётся [].
const files = await hub.files.pick({ multiple: true, accept: ".pdf,image/*", paste: true });
if (files.length) await hub.inbox.add("Материалы к семинару", { files });
await hub.files.save("заметки.txt", new Blob(["Текст заметки"], { type: "text/plain" }));

// Привяжи к нажатию кнопки. ID экрана берётся из манифеста приложения-получателя.
openButton.onclick = () => hub.apps.open("calendar", { open: "event", id: event.id });
hub.apps.onOpen(({ open, id, sourceApp }) => showScreen(open, id));
```

Чтение журнала Хроноса, сводки Корзины и истории дневника доступно встроенным экранам Хаба. Обычное приложение может читать свои события через `hub.calendar.get`.

В отчёте встроенной Статистики при вызове `hub.stats.report(first, after, { topics: true })` поле `reviewTopics` содержит числа `graded` и `remembered` по первой текущей теме карточки (`topic`). Если тема неизвестна, возвращается `null`. Каждый оценённый ответ входит в одну группу. `openTasks` содержит дату текущего снимка `date`, общее количество открытых записей `count`, распределение по спискам `lists` и массив `age` с числом записей возрастом 0–7, 8–14, 15–30, более 30 календарных дней и с неизвестной датой. Тексты задач и вопросов в эти агрегаты не входят.

Встроенная Статистика получает в `hub.stats.report(first, after)` числа `inbox.days[].eligible` и `quick` по дате добавления. Первое число учитывает записи возрастом от 24 часов, второе — сколько из них перенесли или отправили в мусор за первые 24 часа. Поля `inbox.open` и `oldestHours` описывают текущее количество открытых записей и возраст старейшей в полных часах. Если записей нет, возраст равен `null`.

`hub.chronos.categories(first, after)` и `hub.chronos.setCategory(change)` доступны встроенному Хроносу. Категории, назначение занятий, приоритеты и цвета используются в сводках Статистики.

Встроенные «База знаний» и «Книги» могут открыть PDF во внешнем просмотрщике через `hub.files.openPdf(name, blob)`.

Календарь и напоминания требуют устойчивого ID длиной до 32 знаков из `a-z`, цифр, дефиса и подчёркивания. Приложение управляет только собственными записями. Уровни — `silent`, `normal`, `alarm`. Хаб запрашивает подтверждение для каждого нового времени будильника. Приложение получает ошибку, если пользователь отказался. Выбор файлов и отправка поддерживают до 8 файлов общим размером до 128 МиБ.

См. [дополнительные детали Hub API](https://github.com/chadgpttop666/HUB/blob/main/docs/hub-api.md).

### Карточка на «Сегодня»: `hub.today`

Мосты рецензий, читалки и анимаций достижений доступны встроенным «Книгам» и «9 спискам». Песочница приложения не получает доступ к микрофону или камере.

Приложение отдаёт **данные**, хаб рисует карточку сам.

```js
hub.today.set({
  main: "3 заметки",                          // главная строка, с числом
  note: "последняя: купить хлеб",             // одна строка пояснения
  action: { label: "Открыть", open: "list" }, // кнопка (глагол); open вернётся в onAction
});
hub.today.set({ main: "Всё сделано", note: "завтра — 2 дела", done: true });       // тихая карточка без кнопки
hub.today.set({ main: "Осталось 2 из 4", list: [{ text: "хлеб", done: true }, { text: "молоко", done: false }] });
hub.today.onAction(a => showSection(a.open));
```

Вызывай после каждого изменения данных — одинаковая карточка повторно не отправляется.

### Тема и уведомления

```js
hub.theme.get();                               // { id, name, base: "dark" | "light" | "solid", tokens }
hub.theme.onChange(t => redrawChart());        // переменные CSS хаб меняет сам; это — для canvas и графиков
await hub.notify("Таймер закончился", { title: "Учебный блок" });
```

### Помощник вида: `window.HubUI`

```js
HubUI.toast("Удалено", { icon: "trash-2", action: "Отменить", onAction: undo });   // уведомление внизу
HubUI.plural(5, ["заметка", "заметки", "заметок"]);    // «5 заметок»
HubUI.icon("calendar");                                 // строка <svg> значка
HubUI.icons(element);                                   // превратить <i data-icon="…"> в значки внутри элемента
HubUI.greeting();                                       // «Добрый вечер»
```

`<i data-icon="…">` в исходной разметке превращаются в значки сами; в разметке, добавленной скриптом, вызови `HubUI.icons(контейнер)`.

## Оформление

Десять приложений должны выглядеть как одно. Поэтому:

1. Цвет, шрифт, размер шрифта, толщина, скругление, размытие и длительность — **только** `var(--…)` из токенов ниже или готовые классы. Никаких `#hex`, `rgb()`, названий цветов и своих шрифтов. Хаб проверяет это при установке и предупреждает.
2. Только компоненты `hub-*` (ниже). Нужного нет — собери из имеющихся, не рисуй своё.
3. Оставь фон страницы прозрачным. Для текста поверх обоев добавь класс `hub-app-surface` основному контейнеру внутри страницы.
4. Значки — только `<i data-icon="…">` или `HubUI.icon()` из списка ниже; никаких эмодзи.
5. Состояния — атрибутами: `disabled`, `aria-invalid="true"`, `aria-selected`, `aria-pressed`, `aria-busy`, `aria-current`.
6. Всё делается с клавиатуры, фокус виден. Не занимай клавиши хаба: `Ctrl+Пробел`, `Ctrl+K`, `Alt+1…9`, `Ctrl+L`.
7. Одна основная кнопка (`hub-btn--primary`) на экран. Опасное действие — `hub-btn--danger`. Удаление одного элемента — сразу и с «Отменить» в уведомлении, без диалога.
8. Тексты: русский, коротко; кнопка — глагол («Добавить», «Удалить»); числа — `HubUI.plural`; «ёлочки», тире с пробелами; без восклицательных знаков и эмодзи.
9. Своё у приложения — только раскладка (сетка, колонки, отступы через `var(--space-…)`) и тексты.

**На телефоне** то же приложение открывается во весь экран (390 px): при ширине до 600 px раскладка — в одну колонку, всё нажимаемое — от 48 px (`hub-btn--lg`, `hub-input--lg`), главные действия — внизу, ничего не прячется до наведения мыши. Верхнюю строку со стрелкой «назад» рисует хаб.

### Токены темы

Цвета (у каждой темы свои значения — тёмная, светлая, без фото):

{{TOKENS}}

Размеры и движение:

{{SIZES}}

Шрифты: `--font-heading` (Jost — заголовки, крупные числа), `--font-body` (Manrope — всё остальное). Жирного (600+), курсива и ПРОПИСНЫХ нет. Готовые стили текста: `t-display`, `t-title`, `t-heading` (Jost) и `t-body-l`, `t-body`, `t-label`, `t-small`, `t-caption` (Manrope).

### Компоненты

```html
<!-- заголовок экрана и пояснение -->
<h1 class="hub-page-title">Календарь</h1>
<p class="hub-muted">3 события сегодня</p>
<h2 class="hub-section-title">Ближайшие</h2>

<!-- кнопки: обычная, основная (одна на экран), тихая, опасная, маленькая, крупная (телефон), только значок -->
<button class="hub-btn" type="button"><i data-icon="plus"></i>Добавить</button>
<button class="hub-btn hub-btn--primary" type="button">Сохранить <kbd class="hub-kbd">Enter</kbd></button>
<button class="hub-btn hub-btn--quiet" type="button">Пропустить</button>
<button class="hub-btn hub-btn--danger" type="button"><i data-icon="trash-2"></i>Удалить</button>
<button class="hub-btn hub-btn--sm" type="button">Открыть</button>
<button class="hub-btn hub-btn--quiet hub-btn--icon" type="button" aria-label="Ещё"><i data-icon="ellipsis"></i></button>
<div class="hub-btn-row">…кнопки в ряд…</div>

<!-- поля -->
<label class="hub-field"><span class="hub-label">Название</span><input class="hub-input" placeholder="…"></label>
<textarea class="hub-textarea"></textarea>
<label class="hub-select"><select><option>Месяц</option><option>Неделя</option></select></label>
<label class="hub-check"><input type="checkbox"><span>Сделано</span></label>
<label class="hub-switch"><input type="checkbox" role="switch"><span>Напоминать</span></label>
<p class="hub-hint">подсказка</p> <p class="hub-hint hub-hint--error"><i data-icon="circle-alert"></i>Ошибка словами</p>

<!-- стекло (карточка-панель) и список строк -->
<section class="hub-glass" style="padding:var(--space-4)">
  <ul class="hub-list hub-list--divided">
    <li><div class="hub-row">
      <span class="hub-row__lead"><i data-icon="calendar"></i></span>
      <span class="hub-row__body"><span class="hub-row__title">Консультация</span><span class="hub-row__meta">пятница, 16:00</span></span>
      <span class="hub-row__trail">2 ч</span>
    </div></li>
  </ul>
</section>

<!-- вкладки (HubUI оживляет сам: стрелки, Home, End) -->
<div role="tablist" class="hub-tabs" data-hub-tabs>
  <button class="hub-tab" role="tab" aria-selected="true" aria-controls="p1">Месяц</button>
  <button class="hub-tab" role="tab" aria-selected="false" aria-controls="p2" tabindex="-1">Список</button>
</div>
<section id="p1" role="tabpanel">…</section><section id="p2" role="tabpanel" hidden>…</section>

<!-- теги, клавиша, прогресс -->
<span class="hub-tag">учёба</span> <span class="hub-tag hub-tag--accent">сегодня</span> <span class="hub-tag hub-tag--warning"><i data-icon="triangle-alert"></i>просрочено</span>
<kbd class="hub-kbd">Ctrl</kbd>
<progress class="hub-progress" max="10" value="3"></progress>

<!-- пусто -->
<div class="hub-empty"><i data-icon="calendar" class="hub-empty__icon"></i><h2 class="hub-empty__title">Событий нет</h2>
  <p class="hub-empty__text">Добавьте первое или перенесите из корзины.</p>
  <div class="hub-empty__action"><button class="hub-btn hub-btn--primary">Добавить</button></div></div>

<!-- загрузка -->
<span class="hub-spinner" aria-label="Загрузка"></span> <div class="hub-skeleton hub-skeleton--text"></div>

<!-- диалог для одного решения (родной <dialog>, открывать dialog.showModal()) -->
<dialog class="hub-dialog"><form method="dialog">
  <h2 class="hub-dialog__title">Удалить все события?</h2><p class="hub-dialog__body">Их нельзя будет вернуть.</p>
  <div class="hub-dialog__actions"><button class="hub-btn hub-btn--quiet" value="cancel">Отмена</button><button class="hub-btn hub-btn--danger" value="ok">Удалить</button></div>
</form></dialog>
```

### Значки

`<i data-icon="имя">`, размеры 16 (`hub-icon--sm`), 20 (обычный), 24 (`hub-icon--lg`). Только эти имена:

{{ICONS}}

## Нельзя

- Подключать скрипты, стили и шрифты из интернета (`<script src="https://…">`, Google Fonts, CDN). Хаб их заблокирует. Всё нужное — файлами в папке приложения.
- Ходить в сеть без `permissions.network` в манифесте (заблокировано).
- Хранить данные мимо Hub API: в cookie, на «сервере», в файлах.
- Обращаться к `window.parent`, `top`, другим окнам — песочница этого не даст.
- Вставлять пользовательский текст через `innerHTML` без экранирования — используй `textContent`.

## Шаблон — заведомо работает

`manifest.json` — выше. `index.html`:

```html
{{TEMPLATE_HTML}}
```

## Перед тем как отдать

- В файлах нет ни одного `#hex`, `rgb()`, названия цвета, своего шрифта или размера шрифта в обход токенов.
- Нет `<script>`, `<link>` и `@import` на внешние адреса.
- Пустое состояние, загрузка и ошибка нарисованы компонентами выше.
- Всё проходится `Tab` и `Enter`, фокус виден.
- Выглядит правильно в тёмной и светлой теме и на ширине 390 px.
- Записи хранятся отдельными ключами; `hub.inbox.onItem` и `hub.today.set` вызываются, если в манифесте есть `accepts` и `card`.
