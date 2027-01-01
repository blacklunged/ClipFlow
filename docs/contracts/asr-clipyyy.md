# Контракт локального ASR `clipyyy.transcribe`

Контракт карточки 09.04. Обёртка использует только локальный шаг распознавания закреплённого `clipyyy`; автоматический выбор фрагментов, OpenRouter и видеорендер в этот вызов не входят.

## Закреплённый runtime

- Репозиторий: `T3-Venture-Labs-Limited/clipyyy`.
- Ревизия: `fb45e2b0efc300e8f5a090618dc4f4a3c61016e2`.
- Версия пакета: `0.1.0`.
- Upstream: `src/clipyyy/transcribe.py`, SHA-256 `f9397b8d3487b18087ba9cb3735cec87d2237683f42df988aaf5ea11b32d1e29`.
- Модель: `Systran/faster-whisper-small` ревизии `536b0662742c02347bc0e980a01041f333bce120`. Обёртка проверяет SHA-256 `model.bin`.
- Профиль: `faster-whisper small`, язык `ru`. Worker делит доступные логические CPU между процессами распознавания. Python передаёт выделенный бюджет потоков нативным библиотекам.

Скрипт `deploy/clipyyy/transcribe.py` должен запускаться Python из окружения, установленного из точной ревизии выше. Он дополнительно проверяет версию пакета и SHA-256 upstream-файла `clipyyy/transcribe.py`; другой исходник не принимается. Python запускается в isolated mode (`-I`), поэтому текущий каталог и `PYTHONPATH` не подмешивают модули.

## Запуск

Фоновое распознавание обрабатывает аудио фрагментами до 120 секунд и сохраняет каждый распознанный фрагмент в кэш сразу. Повтор использует сохранённые интервалы. Транскрипция публикуется после обработки всего запрошенного диапазона. Переменная `CLIPFLOW_ASR_CHUNK_TIMEOUT_MS` задаёт лимит времени на один вызов Whisper в миллисекундах. По умолчанию это 600000 мс, допустимый максимум 3600000 мс.

`CLIPFLOW_ASR_CPU_THREADS` ограничивает общий бюджет логических CPU, по умолчанию worker использует все доступные ему CPU. `CLIPFLOW_ASR_MAX_PARALLEL_CHUNKS` задаёт максимум процессов, по умолчанию 4. Для параллельного запуска worker учитывает доступную память хоста и контейнера, закладывает 2 ГиБ на процесс и оставляет резерв 512 МиБ. Когда памяти хватает на один процесс, ему выделяется весь доступный бюджет CPU. При распознавании нескольких фрагментов одновременно метрики памяти и диска отражают верхнюю оценку по сумме пиков процессов.

Родительский процесс передаёт минимальное окружение: `PATH`, `CLIPYYY_HOME` и `CLIPFLOW_WHISPER_MODEL_DIR`. `CLIPYYY_HOME` задаёт абсолютный изолированный каталог запуска. `CLIPFLOW_WHISPER_MODEL_DIR` задаёт абсолютный локальный каталог с `model.bin`, `config.json`, `tokenizer.json` и `vocabulary.txt`. Модель передаётся upstream как локальный абсолютный путь, а ответ нормализуется к имени `small`.

```bash
env -i PATH="$PATH" \
  CLIPYYY_HOME=/var/tmp/clipflow/asr-attempt-01 \
  CLIPFLOW_WHISPER_MODEL_DIR=/var/cache/clipflow/whisper-small-snapshot \
  /opt/clipyyy/.venv/bin/python -I \
  /opt/clipflow/deploy/clipyyy/transcribe.py \
  /var/tmp/clipflow/prepared-audio.wav
```

Подготовленный файл — локальный WAV-аудиообъект. Upstream `transcribe` декодирует его через FFmpeg в mono PCM 16 kHz перед распознаванием. Скрипт не принимает URL, не запускает `clipyyy clip`, не импортирует pipeline/select/render и не передаёт OpenRouter, Pexels, Buffer или S3 credentials. Известные переменные credentials и LLM дополнительно удаляются внутри процесса. HF/Transformers offline flags запрещают загрузку модели из сети.

`--check` вместо позиционного файла проверяет закреплённый runtime и загружает модель из указанного локального каталога на CPU без инференса. Он не разрешает model ID и не скачивает веса:

```bash
env -i PATH="$PATH" \
  CLIPYYY_HOME=/var/tmp/clipflow/asr-check \
  CLIPFLOW_WHISPER_MODEL_DIR=/var/cache/clipflow/whisper-small-snapshot \
  /opt/clipyyy/.venv/bin/python -I \
  /opt/clipflow/deploy/clipyyy/transcribe.py --check
```

Код выхода `78` означает отсутствие совместимого runtime или локальной модели. Ненулевой код `1` означает ошибку распознавания, входа или формы ответа. Диагностика не печатает путь к медиа, текст, окружение или traceback. Код `0` и JSON на stdout означают завершённую операцию; `words: []` и `sentences: []` — успешный пустой результат.

## Ответ

На stdout выдаётся одна JSON-запись:

```text
{
  "language": "ru",
  "model": "small",
  "words": [{"word": "...", "start": 0.1, "end": 0.4}],
  "sentences": [{"text": "...", "start": 0.1, "end": 0.4}],
  "resources": {
    "wallMs": 12,
    "cpuMs": 8,
    "peakRssBytes": 123456,
    "diskBytes": 0
  }
}
```

`words[].start/end` и `sentences[].start/end` — upstream seconds от начала переданного аудио; `word` и `text` — строки. Upstream строит предложения из слов по пунктуации с пределом 60 слов. `resources.wallMs` и `cpuMs` — время вызова в миллисекундах, `peakRssBytes` — peak RSS процесса, `diskBytes` — максимальный суммарный размер файлов временного каталога, измеренный во время вызова. Метрики — наблюдения процесса, не обещание стоимости CPU/VPS.

В ClipFlow этот payload остаётся недоверенным и проходит отдельную нормализацию 09.05. Секунды ещё не являются миллисекундами; upstream не предоставляет идентификаторы слов или гарантии границ источника.

## Проверка

Без обращения к сети:

1. На установленной ревизии запустить команду `--check`; код `0` подтверждает импорт правильной функции и чтение локального snapshot.
2. На разрешённом локальном WAV вызвать ту же команду с абсолютным путём к файлу. Сверить JSON shape, `language=ru`, `model=small`, упорядоченные времена и наличие метрик.
3. Сохранить только обезличенный пример, например [`examples/asr-clipyyy-response.json`](examples/asr-clipyyy-response.json). Настоящую речь и пути к исходнику в fixture не копировать.

Детерминированная contract-проверка без модели находится в `deploy/clipyyy/test_transcribe.py`. Она подменяет upstream вызов синтетическим ответом и проверяет argv/runtime boundary, формирование JSON, метрики, пустой успешный результат и код `78`. Для качества русского распознавания нужна отдельная проверка 09.09 на разрешённой записи.
