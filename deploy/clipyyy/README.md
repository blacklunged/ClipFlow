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

Whisper `small` и платный прогон отбора в 02.09 требуют отдельного замера времени, памяти, диска и расхода OpenRouter.
