# Публикации и OAuth

Модуль владеет публикационным контуром этапа B: моделью публикации, расписанием, попытками, событиями и OAuth-доступом к каналам YouTube. Внешние сетевые детали изолированы за портами; предметный слой не импортирует SDK Google.

## Публикация

`model.ts` описывает состояния `scheduled`, `uploading`, `processing`, `published`, `failed`, `reconcile_required`, `restricted`, независимую ревизию расписания, нумерованные попытки и ручной override. Пара `(clipVersionId, accountId)` имеет не более одной активной или успешной публикации; обычный конфликт не создаёт строку override. Источник истины — PostgreSQL (`migrations/0023_publications.sql`).

## Загрузка и наблюдение

`upload-service.ts` доводит одну одобренную `ClipVersion` до внешнего `videoId`. За один запуск он создаёт ровно одну попытку, берёт действующий access token, стримит принятые байты во внешний адаптер и сохраняет результат. Повторная доставка для `published`, `processing` или `reconcile_required` не открывает вторую сессию.

- `video-upload-provider.ts` — порт `VideoUploadProvider` (`insertVideo`, `getVideoStatus`), метаданные, статусы, коды ошибок и `classifyVideoStatus`.
- `fake-video-upload-provider.ts` — детерминированный двойник: отказ до старта, `reconcile_required` после старта, наблюдение за processing и счётчик вставок для проверки отсутствия дубля.
- `publication-upload-repository.ts` — порты `PublicationUploadRepository` и `ClipUploadSourceResolver`.
- `upload-service.ts` — сценарии `runUpload` и `observe`; Google-детали изолированы.
- Google-адаптер `src/infrastructure/http/google-youtube-upload-provider.ts` выполняет resumable upload без публичного URL.

### Инварианты загрузки

- Метаданные (`title`, `description`, `tags`, `privacyStatus`, `selfDeclaredMadeForKids`, `containsSyntheticMedia`, `notifySubscribers`, `publishAt`) валидируются до сети; превышение `maxUploadBytes` (256 ГиБ) отклоняется заранее.
- Потеря ответа после старта переводит публикацию в `reconcile_required` и сохраняет resumable-сессию только как AES-256-GCM шифртекст (`purpose = upload_session`); автоповтор запрещён.
- Токен и resumable session URI не логируются и не возвращаются оператору. `classifyVideoStatus` отличает `restricted` (`rejected`/`terminated`) от технического `failed`.
- Источник — только поток байтов; модуль не знает bucket, object key и не раскрывает публичную ссылку.

### Проверка загрузки

`upload-service.test.ts` и `video-upload-provider.test.ts` покрывают успех, отказ до старта, неизвестный ответ после старта и отсутствие второй вставки. `google-youtube-upload-provider.test.ts` проверяет resumable-сессию, разбор `videos.list` и маппинг квоты. `src/integration/publication-upload-repository.integration.test.ts` проверяет шифрование сессии и запись состояния в реальный PostgreSQL через `test/e2e/integration.sh` (`0026`/`verify_0026`). Живой `videos.insert` требует канала и разрешения (B05.08).

## OAuth

`oauth-service.ts` реализует официальный серверный OAuth 2.0 без пароля Google: `startAuthorization`, `completeAuthorization`, `credentialMetadata`, `ensureAccessToken` и `revokeAuthorization`. Дополнительно модуль поддерживает повторную авторизацию после отзыва.

- `oauth.ts` — PKCE (`S256`), генерация и хэш одноразового `state`, scopes, проверка срока access token и типы материала/метаданных.
- `oauth-provider.ts` — порт `OAuthProvider`. Google реализован в `src/infrastructure/http/google-oauth-provider.ts`, детерминированный двойник для тестов — в `fake-oauth-provider.ts`.
- `oauth-repository.ts` — порт хранилища и граница AES-GCM-шифрования (`OAuthCredentialCipher`).
- `oauth-service.ts` — сценарии start/callback/refresh/revoke с управляемыми часами.

### Инварианты

- Сырой `state` не сохраняется: в БД только SHA-256. Состояние одноразовое и живёт до `expires_at`.
- PKCE `code_verifier`, access и refresh token хранятся только как AES-256-GCM шифртекст с привязкой к `keyId` и записи (AAD). Открытый текст в БД, логи и экспорт не попадают.
- Список scopes, тип токена и срок действия доступны без расшифровки (`credentialMetadata` не содержит токенов).
- Просроченный access token обновляется через refresh token; отсутствие refresh token или отозванный grant переводят канал в `authorization_required` и запрещают загрузку.
- Ключ шифрования ротируется: старые ключи остаются для расшифровки, новые секреты пишутся под текущим ключом (`AesGcmOAuthCredentialCipher`, `reencryptCredential`).

### Ошибки

`OAuthError` с устойчивыми кодами: `OAUTH_NOT_CONFIGURED`, `OAUTH_ACCOUNT_NOT_FOUND`, `OAUTH_ACCOUNT_CONFLICT`, `OAUTH_INVALID_REQUEST`, `OAUTH_INVALID_STATE`, `OAUTH_AUTHORIZATION_REQUIRED`, `OAUTH_EXCHANGE_FAILED`, `OAUTH_REFRESH_FAILED`, `OAUTH_REVOKE_FAILED`, `OAUTH_PROVIDER_RESPONSE_INVALID`, `OAUTH_CREDENTIAL_INVALID`.

### Проверка

`pnpm test:stage-b-domain` запускает `oauth-service.test.ts`, `oauth-credential-codec.test.ts` и `model.test.ts`. Реальный PostgreSQL-репозиторий проверяется в `src/integration/oauth-repository.integration.test.ts` через `test/e2e/integration.sh`. Живой OAuth требует Google Cloud project, канала и callback origin; фиктивный провайдер не делает сетевых вызовов.
