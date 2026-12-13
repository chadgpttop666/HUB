<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/branding/modular/logo-dark.svg">
    <img src="docs/branding/modular/logo-light.svg" width="172" alt="Хаб">
  </picture>
</p>
<h1 align="center">Хаб 1.0</h1>
<p align="center">Дела, календарь, заметки и книги в одном приложении для Windows и Android.<br>Работает без интернета. Данные хранятся на ваших устройствах.</p>
<p align="center">
  <a href="https://github.com/chadgpttop666/HUB/releases/download/v1.0.0/Hub-1.0.0-windows-x64-setup.exe"><img alt="Скачать для Windows x64" src="docs/branding/windows.svg"></a>
  <a href="https://github.com/chadgpttop666/HUB/releases/download/v1.0.0/Hub-1.0.0-android-arm64.apk"><img alt="Скачать для Android ARM64" src="docs/branding/android.svg"></a>
</p>
<p align="center">
  <a href="https://github.com/chadgpttop666/HUB/releases/tag/v1.0.0">Файлы выпуска</a> ·
  <a href="GUIDE.md">Руководство</a> ·
  <a href="docs/screenshots/v1">Галерея</a> ·
  <a href="docs/security.md">Защита данных</a>
</p>

[![Домашний экран в теме «Империя» на ПК и недельный отчёт на телефоне](docs/screenshots/v1/cover.webp)](docs/screenshots/v1)

## От быстрой записи до плана на неделю

Нажмите <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Пробел</kbd> на Windows или откройте виджет на Android. Запишите «В пятницу в 15:00 забрать снимки из фотолаборатории». Мысль останется в **Корзине** до разбора. Из неё можно создать событие в календаре, задачу в «9 списках» или заметку в Базе знаний.

| План на неделю | Фактическое время |
| :--- | :--- |
| [![Расписание по часам в календаре](docs/screenshots/v1/calendar.webp)](docs/screenshots/v1/calendar.webp) | [![Время занятий по дням и категориям в отчёте](docs/screenshots/v1/reports.webp)](docs/screenshots/v1/reports.webp) |
| Разложите дела по дням. Добавьте повторения и напоминания. | Запускайте таймер Хроноса. В отчёте выберите день на графике и посмотрите, на что ушло время. |

## Найдите книгу и всё, что с ней связано

Откройте поиск через <kbd>Ctrl</kbd> + <kbd>K</kbd>. Введите «город», чтобы найти книги, конспекты и встречи. Уточните запрос меткой `#архитектура` или датой `@2026-12`. Нажмите **Связи**, чтобы прикрепить к книге заметку и вернуться из неё к источнику.

[![Поиск по библиотеке, базе знаний и календарю](docs/screenshots/v1/search.webp)](docs/screenshots/v1/search.webp)

## Настройте Хаб под себя

Выберите тему и порядок карточек «Сегодня». Включите только нужные правила. Например, Хаб может предложить запустить таймер к началу встречи или добавить задачу на рецензию, когда вы отметите книгу прочитанной.

<p align="center">
  <img src="docs/screenshots/v1/phone.webp" alt="Главная и быстрый старт Хроноса" width="30%">
  <img src="docs/screenshots/v1/rules.webp" alt="Правила для книг и календаря, тихие часы" width="30%">
  <img src="docs/screenshots/v1/phone-reports.webp" alt="Сравнение времени занятий на телефоне" width="30%">
</p>

## Первый запуск

1. Скачайте [установщик Windows x64](https://github.com/chadgpttop666/HUB/releases/download/v1.0.0/Hub-1.0.0-windows-x64-setup.exe) или [APK для Android ARM64](https://github.com/chadgpttop666/HUB/releases/download/v1.0.0/Hub-1.0.0-android-arm64.apk). Перед обновлением сохраните резервную копию через **Настройки → Данные**.
2. Для локальной работы можно начать без пароля. Если включите пароль, сохраните **ключ восстановления** отдельно от устройства.
3. Для второго устройства настройте [синхронизацию через свой Google Drive](GUIDE.md#как-подключить-google-drive). Понадобятся пароль Хаба и собственные данные OAuth. На втором устройстве выберите «Подключить к существующему».

<details>
<summary><strong>Как добавить своё приложение</strong></summary>

Возьмите [шаблон](templates/app) или приложите [APP_SPEC.md](APP_SPEC.md) к запросу для нейросети. На ПК откройте **Настройки → Приложения** и выберите ZIP. Проверьте запрошенные права. Для публикации обновлений используйте [отдельный ключ автора](docs/extensions-signing.md).

</details>

<details>
<summary><strong>Как запустить из исходников</strong></summary>

```bash
npm ci
npm run dev
```

Браузерный режим использует тестовое хранилище. Для личных данных используйте нативное приложение. [Сборка Tauri, тесты и структура проекта](GUIDE.md#устройство-и-разработка) · [Hub API](docs/hub-api.md) · [Дизайн-система](design-system/README.md)

</details>

[Все версии](https://github.com/chadgpttop666/HUB/releases) · [Сообщить об ошибке](https://github.com/chadgpttop666/HUB/issues/new) · [Проверки и ограничения 1.0](docs/1.0.md)
