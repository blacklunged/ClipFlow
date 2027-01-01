# Воспроизводимый CLI clipyyy

`clipyyy` используется только как заменяемый media engine за адаптером ClipFlow. В ClipFlow не переносятся его FastAPI/React UI, `serve`, встроенный worker, SQLite, Buffer, Pexels и S3. Источник истины о работах и артефактах — PostgreSQL ClipFlow.

## Закреплённая версия

- Репозиторий: `https://github.com/T3-Venture-Labs-Limited/clipyyy`.
- Ревизия: `fb45e2b0efc300e8f5a090618dc4f4a3c61016e2` от 2026-11-05.
- Лицензия: MIT, T3 Venture Labs Limited.
- Версия CLI: `clipyyy 0.1.0`.
- Python: `>=3.11,<3.13`; проверено на Python 3.12.3.
- Зависимости: `uv 0.14.0` и lockfile репозитория (`uv sync --frozen`).
- Медиа: FFmpeg и ffprobe с libass; проверено на FFmpeg 6.1.1-3ubuntu5.
- Загрузка YouTube: Node.js или Deno; проверено на Node.js 24.13.0.

Установка в отдельный каталог с изолированным `CLIPYYY_HOME`:

```bash
export CLIPYYY_DIR=/opt/clipyyy
export CLIPYYY_HOME=/var/lib/clipflow/clipyyy

git clone https://github.com/T3-Venture-Labs-Limited/clipyyy.git "$CLIPYYY_DIR"
git -C "$CLIPYYY_DIR" checkout --detach fb45e2b0efc300e8f5a090618dc4f4a3c61016e2
test "$(git -C "$CLIPYYY_DIR" rev-parse HEAD)" = fb45e2b0efc300e8f5a090618dc4f4a3c61016e2
head -n 1 "$CLIPYYY_DIR/LICENSE" | grep -Fx 'MIT License'
python3 --version
uv --version
(cd "$CLIPYYY_DIR" && uv sync --frozen)
mkdir -p "$CLIPYYY_HOME"
CLIPYYY_HOME="$CLIPYYY_HOME" "$CLIPYYY_DIR/.venv/bin/clipyyy" --version
```

Без OpenRouter команда `clipyyy doctor --json` должна показать `ffmpeg`, `captions` и `downloads` как `ok`, а `llm` — как `false`. Ненулевой код возврата из-за отсутствующего ключа здесь ожидаем.

## Модели и параметры запуска

Upstream default `google/gemini-3.8-flash` запрещён. Модель задаётся явно в окружении и аргументом CLI, который имеет приоритет:

```bash
export CLIPYYY_LLM_PROVIDER=openrouter
export CLIPYYY_LLM_MODEL=moonshotai/kimi-k3.1-pro
export OPENROUTER_API_KEY='...'

"$CLIPYYY_DIR/.venv/bin/clipyyy" clip "$source" \
  --count 1 --min 5 --max 30 --aspect 9:16 --language ru \
  --model moonshotai/kimi-k3.1-pro --json --out "$output_dir"
```

Ключ передаётся только через окружение, не через argv, файлы или журналы. Адаптер ClipFlow сам формирует ограниченное окружение: задаёт `CLIPYYY_HOME`, провайдера, модель и Whisper, не передаёт Pexels/Buffer/S3 и не допускает запуск без `--model`. Каталог `CLIPYYY_HOME` создаётся на одну попытку; общий кеш моделей подключается ссылкой `models`, а рабочий каталог удаляется после сохранения результата или разбора ошибки.

Публичный каталог OpenRouter проверен 2026-12-24 через `clipyyy models` и данные `supported_parameters`:

| Роль | Model ID | `structured_outputs` | Prompt, $/1M | Completion, $/1M |
|---|---|---|---:|---:|
| Основная | `moonshotai/kimi-k3.1-pro` | да | 0.30 | 8.00 |
| Fallback | `minimax/minimax-m4` | да | 0.80 | 3.10 |
| Экономичная | `deepseek/deepseek-v4.1-flash-1214` | да | 0.02 | 0.10 |

Перед каждым платным вызовом эти ID, `structured_outputs` и цены проверяются заново. Внутри `clipyyy` допускается до трёх попыток отбора, а каждый HTTP-запрос имеет до четырёх попыток при `429/5xx` и сетевых сбоях. Fallback запускается ClipFlow только при отказе основной модели; резерв бюджета должен учитывать оба множителя. `clipyyy clip --json` не возвращает фактического провайдера и расход, поэтому ClipFlow сохраняет их как `unknown`, если их нельзя подтвердить по данным OpenRouter.

## Публичный контракт кандидатов

ClipFlow читает только stdout команды `clipyyy clip --json`; SQLite, каталог `runs/*`, `work/*` и внутренние модули движка не являются входом адаптера. Исторический одиночный ответ с `id`, `rank`, `start_seconds`, `end_seconds` и `file` остаётся совместимым и создаёт прежний `clip`-артефакт.

Для пакетного отбора публичный JSON может дополнить каждый готовый элемент полями `hook_start_seconds`, `punchline_start_seconds`, `last_sentence_end_seconds`, `sentences` и `framing`. Время задаётся в секундах относительно начала исходника. `sentences` содержит упорядоченные элементы `{start_seconds, end_seconds, text}`. `framing` содержит `mode` (`face`, `center` или `manual`), положительные `source_width` и `source_height` и упорядоченные `boxes` вида `{at_seconds, x, y, width, height}` в пикселях отображаемого исходника.

Адаптер переводит время в целые миллисекунды и отклоняет ответ целиком, если расширение заполнено частично, если порядок точек или реплик противоречив, если маршрут файла небезопасен либо если прямоугольник кадрирования выходит за исходный кадр. Смешение расширенных и legacy-элементов в одной партии не допускается: молчаливое угадывание панчлайна и кадрирования создавало бы ложные редакционные данные.

Закреплённая ревизия `fb45e2b0efc300e8f5a090618dc4f4a3c61016e2` возвращает только legacy-поля, поэтому для неё сохраняется одиночный путь `02.10`. Пакетный путь сначала использует полный публичный контракт; если его нет, ClipFlow отдельно помечает результат как `clipflow-fallback`: берёт S/E из публичного вывода `clipyyy`, а исходные реплики и начальные точки завязки/панчлайна выводит из уже принятой транскрипции ClipFlow. Карта кадрирования в этом режиме центральная и строится по фактической геометрии источника. Без принятой транскрипции fallback отклоняется, оператор обязан проверить M и кадрирование до экспорта. Адаптер не читает SQLite, `runs/*`, `work/*` и внутренние модули движка.

## Проверка без OpenRouter

Скрипт `deploy/clipyyy/local-smoke.py` проверяет чтение короткого локального файла и локальное распознавание `faster-whisper` без LLM-вызова. Он удаляет `OPENROUTER_API_KEY` из окружения, использует заданный `CLIPYYY_HOME` и печатает JSON с параметрами файла, языком, моделью и словами:

```bash
env -u OPENROUTER_API_KEY CLIPYYY_HOME=/tmp/clipyyy-home \
  /tmp/clipyyy/.venv/bin/python \
  deploy/clipyyy/local-smoke.py /tmp/clipyyy-home/input/local-speech.mp4 \
  --model tiny --language en
```

Проверка 2026-12-24 на локальном файле 3,62 с, 320×180:

- `fetch_source` прочитал файл и определил длительность, ширину и высоту.
- `transcribe` с `tiny` и языком `en` вернул 10 слов и фразу `Hello, this is a short test of local speech recognition.` (0,00–3,12 с).
- Холодный запуск со скачиванием модели: 45,50 с, максимальный RSS 395 240 КБ.
- Прогретый запуск: 1,69 с, максимальный RSS 373 300 КБ, около 339% CPU по `/usr/bin/time -v`.

Занятое место после проверки:

| Путь | Размер |
|---|---:|
| `/tmp/clipyyy` | 964M, из них `.venv` 963M |
| `/tmp/clipyyy-tools` (`uv 0.14.0`) | 38M |
| `/tmp/clipyyy-uv-cache` | 958M, кеш установки, не нужен при работе |
| `CLIPYYY_HOME` | 76M, из них `models/whisper` 75M для `tiny` |

## Профиль A09 для API и worker

Заранее поместите CTranslate2 snapshot `Systran/faster-whisper-small` ревизии `536b0662742c02347bc0e980a01041f333bce120` в отдельный каталог. ASR читает обязательные файлы `config.json`, `model.bin`, `tokenizer.json` и `vocabulary.txt`. SHA-256 модели проверяется перед запуском. Рабочие попытки используют локальный снимок в offline-режиме.

Укажите в окружении API и worker путь `CLIPFLOW_WHISPER_MODEL_DIR` к этому каталогу и `CLIPFLOW_ASR_PYTHON` к Python закреплённого окружения. В выпускном образе заданы `/data/models/whisper-small` и `/opt/clipyyy/.venv/bin/python`. В обоих процессах должны быть доступны одинаковая модель и подготовленный каталог. Проверку `--check` и одиночный запуск на WAV описывает [контракт ASR](../../docs/contracts/asr-clipyyy.md).

## Реальный прогон 2026-12-24 (02.09)

Пользователь разрешил платные вызовы OpenRouter и указал файл `/home/ubuntu/Downloads/Telegram Desktop/Funny_vid1.mp4`: 7 418 178 B, 47,48 с, 720×1280 H.264 30 fps и HE-AAC stereo 44,1 kHz. Перед вызовом публичный каталог OpenRouter повторно подтвердил `structured_outputs` и ставки моделей, а локальное распознавание `tiny` и `small` без OpenRouter подтвердило русскую речь (`small` вернул 12 фраз).

Запуск выполнялся с изолированным `CLIPYYY_HOME`, ключом только из окружения и явными `--model moonshotai/kimi-k3.1-pro`, `CLIPYYY_LLM_MODEL=moonshotai/kimi-k3.1-pro`, `CLIPYYY_LLM_PROVIDER=openrouter`, `CLIPYYY_WHISPER_MODEL=small`, `--language ru`, `--count 1 --min 5 --max 30 --aspect 9:16 --json`.

Результат `run 7a1e90b73756`:

- Выход: 1080×1920 H.264 30 fps + AAC stereo 44,1 kHz, 13,30 с, 7 123 549 B, границы 26,15–39,45 с.
- Полное декодирование FFmpeg прошло, ASS-титры и кадры содержат кириллицу, завязка и концовка совпадают с речью, лицо удерживается в кадре.
- Время: 52,06 с wall clock (transcribe 16 с, select 10 с, reframe 10 с, render 15 с), max RSS 1 388 768 КБ, 398% CPU, без swap.
- Диск: `.venv` 973M, общий кеш моделей 539M (`tiny` и `small`), каталог попытки 18M, выходной каталог 6,9M.
- Отбор: одна результативная попытка, предупреждений о повторной попытке в stderr нет; внутренние HTTP-повторы `clipyyy` наружу не выводятся и остаются `unknown`.
- Провайдер и фактический расход: `unknown`. `clipyyy clip --json` не возвращает provider, usage и cost, а общий `usage` ключа OpenRouter включает вызовы агента, поэтому выделить стоимость одного запуска по нему нельзя. Каталожная ставка `moonshotai/kimi-k3.1-pro` — $0.30/$8.00 за 1M prompt/completion, но это не фактический расход.

## Проверка через ClipFlow API (02.10)

Тот же файл загружен в отдельный локальный API одним чанком 7 418 178 B через `stageObject` и `LocalAcceptedObjects`. Реальный `clipyyy` через адаптер завершился за 46,7 с и создал Artifact `role=clip`, `origin=clipyyy`, с границами 26 150–39 450 мс, engine `0.1.0`/rev `fb45e2b`, моделью `moonshotai/kimi-k3.1-pro` и `provider/cost = unknown`. Повтор с тем же ключом идемпотентности вернул `reused=true` за 14 мс, запрещённая модель получила 400, чужой источник — 404. После рестарта API Artifact, скачивание и SHA-256 `00bc21ac0dd96e718f17f6cd0852fb2de0bdafbbe94b80608e78114744c8ad43` совпали с прямым выходом `02.09`.


## Отбор сцен выпуска

`select-scenes.py` запускается ограниченным фоновым процессом с изолированным
`CLIPYYY_HOME`. На входе локальный принятый исходник и готовая расшифровка
ClipFlow, сгенерированная A09 для всего выпуска или импортированная оператором.
Этап `clipyyy.selection` получает жанровые инструкции, фразы с таймкодами,
запрошенное количество сцен и пределы длительности. Для запуска можно задать
свои критерии отбора и выбрать Kimi K3.1 Pro или DeepSeek V4.1 Flash. Критерии
имеют приоритет перед жанровыми предпочтениями, а требования к таймкодам
и длительности сохраняются. Модель и критерии хранятся в снимке запуска и
используются при повторе отбора. До запроса проверяются наличие выбранной
модели, цены и `structured_outputs` в каталоге OpenRouter. Запрос выделяет
до 8192 токенов на готовый JSON и отключает
внутреннее рассуждение модели. Ответы HTTP
провайдера сохраняются как отдельные коды ошибок. Из карточки запуска можно
повторить отбор на сохранённой расшифровке.

Пресет передаёт `framing: "center"` и сразу сохраняет статичную область по центру.
Для режима `face` этап кадрирования читает короткие видеопрокси и использует подготовленный
`blaze_face_short_range.tflite` из каталога моделей. При недоступном трекинге
сохраняется центр. Фоновая задача сохраняет таймкоды и карту кадрирования через
HighlightService. Кодирование итоговых MP4 на этом этапе отсутствует. Для режима
нужен `OPENROUTER_API_KEY` в окружении worker.
