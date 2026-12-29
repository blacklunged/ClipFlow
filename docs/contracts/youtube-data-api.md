# Контракт публикации в YouTube Shorts через Data API v3

Карточка **B05.01**. Дата проверки официальных источников: **2026-12-29**.

Статус: контракт зафиксирован до написания адаптера. Сетевой адаптер, OAuth-прогоны и реальные публикации в этом контракте не выполняются; живые вызовы относятся к `B05.03`-`B05.09` и требуют отдельного разрешения. Документ фиксирует только проверяемые операции, поля, состояния, квоты и ограничения. Изменяемые детали перед реализацией и перед живым прогоном перепроверяются по ссылкам раздела «Источники».

## 1. Границы и место в архитектуре

Владелец публикационного контура — модуль `publishing` (`src/modules/publishing/`). Сетевые детали YouTube изолированы в инфраструктурном адаптере за интерфейсом, поэтому предметные модули не импортируют SDK Google и не зависят от конкретных HTTP-полей.

- Источник истины — PostgreSQL ClipFlow. Публикация создаётся только из одобренной неизменяемой `ClipVersion` (A13) для конкретного `SocialAccount`.
- Публикация не запускает рендер: медиафайл берётся из S3-совместимого хранилища по проверенной ссылке и передаётся потоком. Публичный URL объекта не выставляется.
- Одна пара `(clipVersionId, accountId)` имеет не более одной активной или успешной публикации. Повтор команды, рестарт worker и повторная доставка относятся к той же записи `Publication`.
- Секреты (client secret, access token, refresh token, resumable session URI) хранятся в защищённой конфигурации и в БД только в шифрованном виде, не попадают в логи, очередь и экспорт.
- Платформа — YouTube Data API v3. Отдельного «Shorts API» нет: вертикальный или квадратный ролик длительностью до 3 минут, загруженный через `videos.insert`, становится Shorts.

## 2. OAuth 2.0

Тип клиента — серверное веб-приложение (Web server application). Пароль Google в ClipFlow не вводится.

| Элемент | Значение | Источник |
|---|---|---|
| Endpoint авторизации | `https://accounts.google.com/o/oauth2/v2/auth` | OAuth 2.0 web server |
| Endpoint токена | `https://oauth2.googleapis.com/token` | OAuth 2.0 web server |
| Endpoint отзыва | `https://oauth2.googleapis.com/revoke?token=<token>` | YouTube authentication |
| `response_type` | `code` | OAuth 2.0 web server |
| `access_type` | `offline` (нужен refresh token) | OAuth 2.0 web server |
| `prompt` | `consent` при первом выборе канала или когда требуется новый refresh token | практика OAuth |
| `include_granted_scopes` | `true` | OAuth 2.0 web server |
| `state` | обязателен, защита от CSRF и повторного callback | OAuth 2.0 web server |
| `code_challenge` / `code_challenge_method` | PKCE (`S256`) на стороне сервера | OAuth 2.0 web server |

### 2.1. Скоупы

Запрашивается минимально необходимый набор; полный `https://www.googleapis.com/auth/youtube` не используется как базовый.

| Скоуп | Назначение в ClipFlow |
|---|---|
| `https://www.googleapis.com/auth/youtube.upload` | `videos.insert` — загрузка ролика |
| `https://www.googleapis.com/auth/youtube.readonly` | `channels.list`, `videos.list` владельца, проверка channel ID и чтение статуса |
| `https://www.googleapis.com/auth/yt-analytics.readonly` | `reports.query` — просмотры и удержание через YouTube Analytics API |

- `videos.update` и `videos.delete` требуют `youtube` или `youtube.force-ssl`. Удаление и правка метаданных не входят в базовый загрузочный профиль; отдельный набор прав вводится только если операция действительно нужна.
- `youtube.upload` не покрывает `channels.list`. Проверка, что авторизован нужный канал, выполняется отдельно с `youtube.readonly`.
- Режим Testing приложения ограничен 100 тестовыми пользователями и даёт refresh token на 7 дней. Для постоянной публикации приложение переводится в In production; до верификации Google действует потолок 100 пользователей и предупреждающий экран.

### 2.2. Проверка канала

После обмена кода адаптер вызывает `channels.list` с `part=snippet,contentDetails` и `mine=true`, извлекает `channel id`, название и uploads-плейлист (`contentDetails.relatedPlaylists.uploads`). Соответствие `accountId ↔ channelId` подтверждается оператором до первой публикации.

## 3. Загрузка: `videos.insert`

| Параметр | Значение |
|---|---|
| Upload URI (media) | `POST https://youtube.googleapis.com/upload/youtube/v3/videos` |
| Metadata URI | `POST https://youtube.googleapis.com/youtube/v3/videos` |
| `part` | обязателен; идентифицирует устанавливаемые и возвращаемые свойства |
| Максимальный размер | 256 ГиБ |
| MIME | `video/*` или `application/octet-stream` |
| Скоуп | один из `youtube`, `youtubepartner`, `youtube.force-ssl`, `youtube.upload` |

Metadata-only запрос к этому методу завершается ошибкой `400 badRequest`. Публичная передача файла идёт через resumable upload.

### 3.1. Записываемые части

Записываемые части: `brandPartner`, `localizations`, `paidProductPlacementDetails`, `recordingDetails`, `snippet`, `status`. Поля, помеченные `Output only.`, устанавливать нельзя.

`snippet`:
- `title` — если не задан, используется заголовок `Slug` или `unknown`;
- `description`;
- `tags`;
- `categoryId` — если не задан, берётся категория по умолчанию;
- `defaultLanguage`, `defaultAudioLanguage`.

`status`:
- `privacyStatus` — если не задан, по умолчанию `public`; допустимые базовые значения `public`, `private`, `unlisted`;
- `selfDeclaredMadeForKids` — обязательное осознанное решение; хранится как явный параметр публикации;
- `containsSyntheticMedia` — заполняется, если ролик содержит синтетический или изменённый контент;
- `madeForKids`, `embeddable`, `license`, `publicStatsViewable` — при необходимости;
- `publishAt` — запланированная публикация: при `privacyStatus=private` и будущем `publishAt` ролик становится публичным в указанное время.

Для ClipFlow `containsSyntheticMedia` и `selfDeclaredMadeForKids` — обязательные явные поля публикации, а не значения по умолчанию.

Параметр запроса `notifySubscribers` (`true` по умолчанию) фиксируется в конфигурации публикации.

### 3.2. Resumable upload

Шаги протокола:

1. Старт сессии: `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=...` с заголовками `Authorization`, `Content-Length`, `Content-Type: application/json; charset=UTF-8`, `X-Upload-Content-Length`, `X-Upload-Content-Type`. Тело — объект `Video`.
2. Ответ `200 OK` содержит заголовок `Location` — URI сессии. URI имеет конечное время жизни и хранится только как временный секрет.
3. Загрузка байтов: `PUT` на URI сессии с `Authorization`, `Content-Length`, `Content-Type` и телом файла.
4. Возобновление: `PUT` с `Content-Range: bytes FIRST_BYTE-LAST_BYTE/TOTAL_CONTENT_LENGTH`, где `FIRST_BYTE` на единицу больше последнего подтверждённого байта.
5. Завершение: успешный ответ содержит ресурс `Video` с `id` — внешним идентификатором публикации.

Файл читается потоком из хранилища; длинное видео не загружается целиком в память Node.js.

## 4. Состояния и жизненный цикл

`videos.list` с `part=status,processingDetails` (владелец) и `part=statistics,contentDetails,snippet` (статус и метрики) используется для наблюдения.

`status.uploadStatus` (Output only):

| Значение | Смысл |
|---|---|
| `uploaded` | загружен, но не обработан |
| `processed` | успешно обработан |
| `failed` | обработка не удалась, см. `failureReason` |
| `rejected` | отклонён платформой, см. `rejectionReason` |
| `deleted` | удалён |

`status.failureReason`: `conversion`, `invalidFile`, `emptyFile`, `tooSmall`, `codec`, `uploadAborted`.

`status.rejectionReason`: `copyright`, `inappropriate`, `duplicate`, `termsOfUse`, `uploaderAccountSuspended`, `length`, `claim`, `uploaderAccountClosed`, `trademark`, `legal`.

`processingDetails.processingStatus`: `processing`, `succeeded`, `failed`, `terminated`. `processingFailureReason`: `uploadFailed`, `transcodeFailed`, `streamingFailed`, `other`. `processingProgress` (`partsTotal`, `partsProcessed`, `timeLeftMs`) рассчитан на опрос.

### 4.1. Отображение в состояния ClipFlow

| Состояние ClipFlow | Источник |
|---|---|
| `scheduled` | расписание задано, окно не наступило |
| `uploading` | стартовала или возобновляется resumable-сессия |
| `processing` | загрузка завершена, `uploadStatus=uploaded` или `processingStatus=processing` |
| `published` | `uploadStatus=processed`; при `publishAt` — до наступления времени видимость `private` |
| `failed` | терминальная техническая ошибка загрузки; повтор только по решению оператора |
| `reconcile_required` | исход вызова неизвестен (таймаут после старта, потеря ответа) |
| `restricted` | `rejected`/`terminated` либо подтверждённое ограничение канала; очередь канала останавливается |

Переход в `restricted` не запускает автоматическую перепубликацию. Все переходы сохраняются как события публикации.

## 5. Квоты

- `videos.insert` использует отдельный bucket Video Uploads: **1 unit за вызов**, по умолчанию **100 загрузок в день** и **100 в минуту на проект**.
- Остальные методы (в том числе `videos.list`, `channels.list`, `playlistItems.list`) используют общий bucket **10 000 units в день на проект**.
- `search.list` также имеет отдельный bucket, 100 вызовов в день, 1 unit за вызов.
- Дневные квоты сбрасываются в полночь по тихоокеанскому времени.
- Дополнительная квота выдаётся только через compliance audit.
- Дробление доступа по нескольким проектам ради отдельной квоты запрещено.

Значения лимитов — конфигурация (`YOUTUBE_VIDEOS_INSERT_DAILY_LIMIT`, `YOUTUBE_VIDEOS_INSERT_PER_MINUTE`), а не магические константы. Локальные и тестовые прогоны используют явные test values. Резерв project quota и локального лимита канала выполняется атомарно до старта upload (`B05.05`).

## 6. Метрики

- YouTube Analytics API: `GET https://youtubeanalytics.googleapis.com/v2/reports`, `ids=channel==MINE` или `channel==CHANNEL_ID`, `metrics=...` (например `views`, `estimatedMinutesWatched`, `averageViewDuration`, `averageViewPercentage`, `likes`, `comments`, `shares`), `dimensions=video` или `day`, `filters=video==VIDEO_ID`.
- Скоуп: `https://www.googleapis.com/auth/yt-analytics.readonly` (немировые метрики); монетарные метрики требуют отдельного `yt-analytics-monetary.readonly` и не входят в базовый профиль.
- Задержка обработки данных Analytics — 48–72 часа; `endDate` включает только дни, полностью обработанные по всем запрошенным метрикам.
- Порядок колонок определяется заголовком ответа, а не порядком `metrics` в запросе.
- Снимки запрашиваются относительно фактического времени публикации: 24/72 часа и 7/14 дней. Горизонт, timezone, запрошенные поля и недоступное значение сохраняются явно. Повтор не перезаписывает исторический снимок. Ошибка авторизации не превращается в нулевые просмотры.

## 7. Правка, удаление и ограничения

- `videos.update`: `PUT https://youtube.googleapis.com/youtube/v3/videos`, `part` обязателен, `id` в теле обязателен. При обновлении `snippet` одновременно требуются `snippet.title` и `snippet.categoryId`. Опущенные свойства очищаются или сбрасываются к значениям по умолчанию. Требуется `youtube` или `youtube.force-ssl`.
- `videos.delete`: `DELETE https://youtube.googleapis.com/youtube/v3/videos?id=...`, успех — `204 No Content`. Требуется `youtube` или `youtube.force-ssl`.
- `contentDetails.regionRestriction` содержит `allowed` или `blocked` — список кодов стран. Пустой список означает блокировку/доступность во всех странах соответственно.
- Удаление или подтверждённое ограничение канала/ролика не запускает автоматическую перепубликацию; затрагиваемая очередь канала останавливается, событие сохраняется, оператор уведомляется.

## 8. Отображение ошибок

| Ответ/условие | Код ClipFlow | Поведение |
|---|---|---|
| `400 badRequest` | `YOUTUBE_BAD_REQUEST` | не повторять; исправить метаданные/файл |
| `401`/`invalid_grant` | `YOUTUBE_AUTH_REQUIRED` | остановить канал, запросить повторную авторизацию |
| `403 forbidden` | `YOUTUBE_FORBIDDEN` | остановить затронутую очередь, показать оператору |
| `403 quotaExceeded` | `YOUTUBE_QUOTA_EXCEEDED` | отложить до сброса квоты, не повторять немедленно |
| `403 uploadLimitExceeded` | `YOUTUBE_UPLOAD_LIMIT` | отложить публикацию канала, не считать успехом |
| `404` | `YOUTUBE_NOT_FOUND` | не повторять, проверить идентификаторы |
| `5xx`/сеть до старта upload | `YOUTUBE_TRANSIENT` | ограниченный retry с backoff |
| Таймаут/потеря ответа после старта upload | `YOUTUBE_RECONCILE_REQUIRED` | `reconcile_required`; автоматический повтор запрещён до подтверждения |

Reconciliation: если внешний ID уже известен (`videos.list` по `id`), публикация связывается повторно. Если ответ `videos.insert` потерян и ID неизвестен, кандидаты ищутся в uploads-плейлисте канала (`channels.list` → `contentDetails.relatedPlaylists.uploads`, затем `playlistItems.list`) по заголовку и времени в окне попытки. До подтверждения новый upload не стартует.

## 9. Контракт адаптера

Предметный интерфейс (реализуется в `B05.03`-`B05.06`):

| Операция | Вход | Результат |
|---|---|---|
| `startAuthorization(accountId)` | account | URL авторизации + защищённый `state` |
| `completeAuthorization(code, state)` | OAuth callback | сохранённый credential, проверенный `channelId` |
| `refreshAccessToken(accountId)` | account | действующий access token |
| `revokeAuthorization(accountId)` | account | отзыв и очистка credential |
| `insertVideo(publicationId)` | publication | внешний `videoId` либо `reconcile_required` |
| `getVideoStatus(videoId)` | videoId | `uploadStatus`, `processingStatus`, причины |
| `queryMetrics(accountId, videoId, window)` | account, video, window | снимок метрик |

Fake provider в тестах проверяет processing, отказ до старта, неизвестный ответ после старта и отсутствие второго upload при повторе. Токены и upload URI не логируются.

## 10. Что перепроверить перед реализацией и живым прогоном

- Актуальные версии endpoint'ов, набор и статус скоупов, поведение consent screen и лимиты пользователей In production.
- Точные значения квот Video Uploads и общего bucket на дату прогона.
- Обязательность и семантику полей `status` (`selfDeclaredMadeForKids`, `containsSyntheticMedia`, `publishAt`) и ограничения правки `snippet`.
- Доступные метрики Analytics для нужного канала и задержку данных.
- Способ reconciliation при потерянном ответе `videos.insert` без внешнего ID.
- Ограничения удаления/правки и влияние ограничений канала на очередь.

## 11. Источники

| ID | Документ | Ссылка | Дата |
|---|---|---|---|
| S1 | `videos.insert` | https://developers.google.com/youtube/data/reference/rest/v3/videos/insert | 2026-12-29 |
| S2 | Resumable Uploads | https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol | 2026-12-29 |
| S3 | Implement authorization | https://developers.google.com/youtube/data/guides/authentication | 2026-12-29 |
| S4 | OAuth 2.0 for Web Server Applications | https://developers.google.com/identity/protocols/oauth2/web-server | 2026-12-29 |
| S5 | Determine quota cost | https://developers.google.com/youtube/data/determine_quota_cost | 2026-12-29 |
| S6 | Quota and Compliance Audits | https://developers.google.com/youtube/data/guides/quota_and_compliance_audits | 2026-12-29 |
| S7 | REST Resource: videos | https://developers.google.com/youtube/data/reference/rest/v3/videos | 2026-12-29 |
| S8 | `videos.list` | https://developers.google.com/youtube/data/reference/rest/v3/videos/list | 2026-12-29 |
| S9 | `videos.update` | https://developers.google.com/youtube/data/reference/rest/v3/videos/update | 2026-12-29 |
| S10 | `videos.delete` | https://developers.google.com/youtube/data/reference/rest/v3/videos/delete | 2026-12-29 |
| S11 | Analytics `reports.query` | https://developers.google.com/youtube/analytics/reference/reports/query | 2026-12-29 |
| S12 | Analytics authorization | https://developers.google.com/youtube/reporting/guides/authorization | 2026-12-29 |
| S13 | Analytics channel reports | https://developers.google.com/youtube/analytics/channel_reports | 2026-12-29 |
| S14 | Upload a Video | https://developers.google.com/youtube/data/guides/uploading_a_video | 2026-12-29 |

Внутренние материалы проекта: [13. Мультиаккаунтная публикация Shorts](../research/deep/13-multi-account-youtube-shorts-publishing.md), [14. Каналы YouTube](../research/deep/14-youtube-channel-setup-and-metadata.md), [STAGE_B_PLAN.md](../../STAGE_B_PLAN.md).
