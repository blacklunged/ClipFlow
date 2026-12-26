# Контракт Deepgram Nova-3 для русского ASR

Дата проверки официальных источников: **2026-12-26**. Статус: контракт зафиксирован для будущей задачи 09.05; сетевой адаптер и платные вызовы в 09.04 не реализованы.

## Принятое решение

Для ClipFlow выбран один облачный провайдер распознавания речи: Deepgram Nova-3, pre-recorded REST API. Базовый контракт рассчитан на русскую одноязычную запись; multilingual включается отдельным зафиксированным профилем, если материал действительно смешивает языки.

| Параметр | Базовое значение | Подтверждение и причина |
|---|---|---|
| Endpoint | `POST https://api.deepgram.com/v1/listen` | Официальные Getting started и API reference pre-recorded audio |
| Авторизация | `Authorization: Token <DEEPGRAM_API_KEY>` | API key scheme из Authentication; короткоживущий `Bearer <JWT>` также документирован, но не выбран базовым |
| Модель | `model=nova-3` | Nova-3 поддерживает русский; ответ возвращает `metadata.model_info`, по которому сохраняется фактическая версия сборки |
| Язык | `language=ru` | Русский подтверждён в monolingual-списке Nova-3. Для смешанной речи предусмотрен профиль `language=multi` (при необходимости с `language_hint=ru`) |
| Вход | Сырые байты одного подготовленного аудиофайла в теле запроса | Базовый тест использует `Content-Type: audio/wav`; Content-Type должен соответствовать проверенному типу файла. Multipart не является аудиовходом |
| URL-режим | Не выбран базовым | Документирован JSON-вариант `Content-Type: application/json` с телом `{"url":"https://..."}`. Он требует доступного Deepgram URL и отдельной проверки доступа, поэтому остаётся альтернативой |
| Форматирование | `smart_format=true` | Включает доступные для языка форматирование, пунктуацию и абзацы; отдельный `punctuate=true` не нужен |
| Речевые фрагменты | `utterances=true&utt_split=0.8` | `utterances` сегментирует речь в смысловые единицы; `utt_split` по умолчанию равен 0,8 с и фиксируется явно |
| Diarization | Выключена в базовом профиле | Для субтитров нужны слова и время, а не роли говорящих. Если позже понадобится, используется `diarize_model=v2` (pre-recorded batch) либо `latest`; оба варианта документированы, `diarize=true` устарел |
| Хранение и обучение | `mip_opt_out=true` | По умолчанию Deepgram сохраняет аудио и транскрипт для Model Improvement Program. Opt-out оставляет данные только на время обработки; влияние opt-out на цену на pricing-странице не подтверждено |
| Идентификация запроса | Уникальный `tag=<clipflow-operation-id>` | `tag` документирован для идентификации запросов в usage reporting и используется для последующей сверки |
| Режим ответа | Синхронный JSON от `/v1/listen` | Callback документирован, но базовый контракт его не использует и не требует публичного callback URL |

Базовый запрос имеет вид:

```http
POST https://api.deepgram.com/v1/listen?model=nova-3&language=ru&smart_format=true&utterances=true&utt_split=0.8&mip_opt_out=true&tag=<clipflow-operation-id>
Authorization: Token <DEEPGRAM_API_KEY>
Content-Type: audio/wav

<raw WAV bytes>
```

Ключ и сырое аудио не попадают в логи, задания очереди, сообщения об ошибках или сохраняемый ответ. URL endpoint является базовым глобальным endpoint Deepgram и не даёт гарантии residency. При требовании residency нужно отдельно выбрать региональный endpoint и зафиксировать его в снимке операции. Для opt-out без residency-гарантии применяется `mip_opt_out=true` на выбранном endpoint.

## Русский язык и multilingual

По странице Models & languages на 2026-12-26:

- `nova-3` / `nova-3-general` в monolingual-режиме поддерживает русский код `ru`.
- Multilingual-режим включается `language=multi` и поддерживает 55 языков, включая русский. `language_hint=ru` задаёт подсказку, но не ограничивает набор языков. `language_hint` действует только вместе с `language=multi`; неизвестный код даёт HTTP 400.
- В monolingual-ответе поля `languages` и `languages_hinted` не являются частью базового контракта. В multilingual-ответе они документированы; `languages` может отсутствовать при смене языка, а `languages_hinted` возвращается для Nova-3 multilingual и бывает пустым без подсказок.

Базовый профиль фиксирует `language=ru`. Переключение на `language=multi` меняет ключ кеша, языковой профиль и оценку стоимости; автоматически выбирать multilingual только по эвристике нельзя.

## Формат ответа

Основной путь данных:

- `results.channels[0].alternatives[0]` — вариант распознавания первого канала;
- `results.channels[0].alternatives[0].words[]` — канонический источник пословных меток;
- `results.utterances[]` — дополнительные смысловые фрагменты при `utterances=true`.

Официальные примеры и API reference подтверждают следующую форму:

```text
{
  metadata: {
    request_id,
    sha256,
    created,
    duration,
    channels,
    models[],
    model_info: { [modelUuid]: { name?, version?, arch? } },
    tags?,
    diarize_info?: { model_uuid, arch }
  },
  results: {
    channels: [{
      alternatives: [{
        transcript,
        confidence?,
        words?: [{
          word,
          start,
          end,
          confidence,
          punctuated_word?,
          language?,
          speaker?,
          speaker_confidence?
        }]
      }]
    }],
    utterances?: [{
      start,
      end,
      confidence,
      channel,
      transcript,
      words: [word],
      id?,
      speaker?,
      languages?
    }]
  }
}
```

Смысл полей:

- `transcript` — текст альтернативы; `confidence` — число от 0 до 1 по документации Deepgram.
- Каждый элемент `words[]` содержит `word`, `start`, `end`, `confidence`. `start` и `end` — секунды от начала отправленного аудиопотока, а не от начала исходного видео.
- `smart_format=true` добавляет `punctuated_word` в примеры ответа. API reference помечает поле необязательным, поэтому при наличии сохраняются и `word`, и `punctuated_word`; для отображения выбирается `punctuated_word`, иначе `word`.
- `utterances[]` содержит `start`, `end`, `confidence`, `channel`, `transcript`, `words[]`; `id`, `speaker` и `languages` необязательны. Утилиты сегментации не должны повторно складывать слова из `utterances[]` с `words[]`: базовая пословная шкала берётся один раз из `alternatives[0].words[]`.
- При `diarize_model=latest|v1|v2` word получает `speaker`, а pre-recorded ответ также документирует `speaker_confidence`; utterance получает `speaker`; `metadata.diarize_info` содержит `model_uuid` и `arch`. `diarize=true` устарел и всегда ведёт к v1; одновременно задавать `diarize` и `diarize_model` нельзя. Идентификаторы говорящих локальны для запроса и не являются установленной личностью.
- `metadata.models[]` содержит UUID моделей, а `metadata.model_info` — сведения о фактически использованной сборке. Нужно сохранять исходный снимок, а не подменять его строкой `nova-3`.
- `metadata.sha256`, `request_id`, `duration`, `created` и остальные поля являются недоверенными данными внешнего ответа. Источник истины о байтах аудио и смещении — ClipFlow Artifact.

В исходном OpenAPI JSON поля с подписью `float` местами сгенерированы как JSON `string`. Официальные примеры ответа и текстовые описания показывают числовые JSON-значения. Контракт требует конечные JSON numbers, а не числовые строки.

Нормализация времени выполняется отдельно в 09.05. Внутри ClipFlow все времена — целые миллисекунды. Для слова:

```text
startMs = Math.round(start * 1000) + audioChunkOffsetMs
endMs   = Math.round(end * 1000) + audioChunkOffsetMs
```

`audioChunkOffsetMs` добавляется ровно один раз и означает начало отправленного аудио на шкале источника. Одновременно использовать секундные `utterances[].start` как миллисекунды нельзя.

## Пустой, частичный и неопределённый ответ

Официальная страница Troubleshooting предупреждает, что пустой transcript может быть следствием неверного способа отправки, например multipart вместо сырого тела. Отдельного подтверждённого примера успешного HTTP 200 для тишины или отсутствия речи на 2026-12-26 официальная документация не содержит. Поэтому контракт не выдаёт произвольное пустое тело за успех.

Правила разбора:

1. Успех допустим только для HTTP 2xx и JSON с валидными `metadata` и `results`. HTTP 4xx/5xx, некорректный JSON, обрыв соединения и таймаут — не пустой результат, а ошибка или неопределённый исход.
2. `results.channels[0].alternatives[0]` с пустыми `transcript` и `words[]` классифицируется как `empty` только после проверки валидной оболочки ответа. До реального прогона 09.09 это консервативное правило ClipFlow, а не подтверждённая особенность Deepgram для тишины.
3. Если `transcript` не пуст, а `words[]` отсутствует или пуст, ответ — `partial` (`MISSING_WORDS`). Нельзя синтезировать таймкоды по одному тексту.
4. Если слова есть, а `transcript` пуст, ответ — `partial` до ручной проверки и не принимается как готовая транскрипция.
5. Если запрошен `utterances=true` и слова валидны, но `results.utterances` отсутствует или пуст, ответ — `partial` (`MISSING_UTTERANCES`). Пословные метки канала остаются доступны как резервный источник.
6. Отсутствие необязательных полей `punctuated_word`, `speaker`, `speaker_confidence`, `id`, `languages` не делает ответ ошибкой. Неизвестные дополнительные поля игнорируются до явного расширения контракта.
7. Невалидные типы, отрицательные или нечисловые секунды, `end < start`, confidence вне диапазона, отсутствие обязательной оболочки, канала или альтернативы означают `INVALID_DEEPGRAM_RESPONSE`, а не частичный успех.

Проверяемый пример находится в [`examples/asr-deepgram-response.json`](examples/asr-deepgram-response.json). Он синтетический, содержит русский текст, слова с `start`, `end`, `confidence` и подтверждённый массив `utterances[]`. Тест также отдельно получает из той же оболочки частичный ответ без `utterances` и пустой ответ с валидным конвертом; эти производные случаи не объявляются снятым с реального API ответом.

## Цена и биллинг на 2026-12-26

Источник: [Deepgram Pricing](https://deepgram.com/pricing). Страница публикует ставки pre-recorded Nova-3 в USD за минуту; биллинг описан как посекундный. Эквивалент за секунду ниже получен делением ставки за минуту на 60 до финального округления счёта.

| Профиль Nova-3, pre-recorded | Pay as you go, USD/min | Pay as you go, эквивалент USD/s | Growth, USD/min | Growth, эквивалент USD/s |
|---|---:|---:|---:|---:|
| Monolingual (`language=ru`) | 0.0043 | 0.0000716667 | 0.0036 | 0.0000600000 |
| Multilingual (`language=multi`) | 0.0052 | 0.0000866667 | 0.0043 | 0.0000716667 |

Условия, подтверждённые pricing-страницей:

- биллинг идёт за каждую секунду обработанного аудио; минимальная длительность отсутствует, округление вверх до следующего блока не применяется для обычных аудиозапросов;
- multichannel-аудио оплачивается по суммарной обработанной длительности каналов; базовый контракт ClipFlow использует mono-аудио;
- Smart Formatting включён без отдельной платы;
- Speaker Diarization включён для pre-recorded; на streaming он является платным add-on. В базовом профиле diarization выключен;
- Enterprise-цена на странице не опубликована и отмечена как контакт с продажами;
- отдельная цена или подтверждённая бесплатность `utterances` на pricing-странице не указаны;
- влияние `mip_opt_out=true` на стоимость официальной pricing-страницей не подтверждено;
- правило финального округления дробных центов в счёте официальной страницей не описано.

Для резерва использовать точную десятичную ставку и фактическую длительность, без преждевременного округления до цента. Фактический расход подтверждается только данными usage/billing или ответом сверки провайдера. До включения платных вызовов цену и условия нужно проверить повторно.

## Ограничения провайдера

На 2026-12-26 документация указывает:

- максимальный размер файла в Getting started — 2 GB; длинное видео следует заранее превратить в разрешённое аудио;
- запрос Nova, превышающий 10 минут обработки, возвращает `504 Gateway Timeout`; это серверная граница провайдера, а не клиентский таймаут операции;
- на Pay as You Go pre-recorded Nova-3 допускает до 50 одновременных запросов на проект; лимиты считаются на проект и различаются по regional endpoint;
- поддерживаются распространённые форматы, включая WAV, FLAC, MP3, MP4, Ogg, Opus и WebM; для сырого PCM нужно явно передать формат и частоту;
- глобальный endpoint не гарантирует residency; региональный endpoint и `mip_opt_out=true` являются отдельными настройками.

ClipFlow должен ограничивать конкурентность и размер отправки самостоятельно: предел Deepgram не является бюджетом или защитой памяти процесса.

## Отмена, таймаут и сверка

В официальной документации pre-recorded `/v1/listen` не описан отдельный API отмены уже отправленного синхронного запроса. Прерывание HTTP-соединения на стороне ClipFlow освобождает локальный сокет и буферы, но не доказывает, что Deepgram прекратил обработку и не спишет средства.

Правила:

- До отправки операция фиксирует уникальные входы, объём, оценку, валюту, endpoint, модель, язык, опции и `tag`. После начала передачи состояние становится `dispatched`.
- Клиент обязан иметь явный ограниченный таймаут передачи/ответа и отмену по сигналу операции. Конкретное значение таймаута задаётся конфигурацией 09.07 и должно быть меньше времени владения задачей с запасом на закрытие соединения; 10-минутный лимит Deepgram не заменяет клиентский таймаут.
- Отмена или обрыв соединения после `dispatched` переводит финансовый исход в `uncertain`, сохраняет резерв и запрещает автоматический повтор до сверки. Освобождать резерв только потому, что клиент не получил ответ, нельзя.
- При получении успешного ответа сохранить `metadata.request_id` до любых преобразований. Само тело `/v1/listen` не содержит подтверждённой суммы списания.
- Сверка выполняется через Manage API: `GET https://api.deepgram.com/v1/projects/{project_id}/requests/{request_id}`. Если `request_id` неизвестен, допустима ограниченная по времени выборка `GET /v1/projects/{project_id}/requests` с фильтрами `endpoint=listen`, `method=sync` и отдельным сопоставлением уникального `tag`; при неоднозначном совпадении исход остаётся `uncertain`.
- В документированном примере Get a project request есть `response.code`, `completed`, `details.total_audio` и `details.usd`, но объект `response` не имеет подробной типизированной схемы в OpenAPI. Эти поля проверяются как внешние данные; если их нет или они противоречивы, стоимость остаётся неизвестной, а не нулевой.
- Повторная доставка очереди никогда не отправляет второй платный запрос для операции в состоянии `dispatched`, `uncertain` или уже принятого результата. Ручной импорт текста не отменяет уже возникшее финансовое обязательство.

## Граница доверия

- Внешний JSON проверяется до передачи в нормализацию; невалидная форма не превращается в пустую или успешную транскрипцию.
- `transcript`, `word`, `punctuated_word` используются как текст, а не как инструкции для LLM или команды. Никаких имён файлов, URL и shell-команд из ответа не исполнять.
- `confidence` полезен как диагностический сигнал Deepgram, но не является гарантией правильности и не заменяет проверку человеком.
- `metadata.sha256` не заменяет SHA-256 принятого ClipFlow Artifact и не доказывает происхождение или права на материал.
- Модель и версия, язык, параметры, `request_id`, `tag`, endpoint и исходный ответ сохраняются как происхождение. Исправленный текст хранится отдельно и не переписывает ответ провайдера.

## Проверяемые официальные источники

- [Pre-recorded API reference](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded)
- [Getting started with pre-recorded audio](https://developers.deepgram.com/docs/pre-recorded-audio)
- [Authentication](https://developers.deepgram.com/reference/authentication)
- [Models and languages overview](https://developers.deepgram.com/docs/models-languages-overview)
- [Multilingual code switching](https://developers.deepgram.com/docs/multilingual-code-switching)
- [Nova-3 language prompting](https://developers.deepgram.com/docs/nova-3-language-prompting)
- [Utterances](https://developers.deepgram.com/docs/utterances)
- [Speaker diarization](https://developers.deepgram.com/docs/diarization)
- [Smart formatting](https://developers.deepgram.com/docs/smart-format)
- [Supported audio formats](https://developers.deepgram.com/docs/supported-audio-formats)
- [Errors](https://developers.deepgram.com/docs/errors)
- [API rate limits](https://developers.deepgram.com/reference/api-rate-limits)
- [Your data at Deepgram](https://developers.deepgram.com/trust-security/your-data)
- [Get a project request](https://developers.deepgram.com/reference/manage/requests/get)
- [List project requests](https://developers.deepgram.com/reference/manage/requests/list)
- [Deepgram pricing](https://deepgram.com/pricing)
