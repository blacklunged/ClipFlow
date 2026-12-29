# Публикации и OAuth

Модуль владеет публикационным контуром этапа B: моделью публикации, расписанием, попытками, событиями и OAuth-доступом к каналам YouTube. Внешние сетевые детали изолированы за портами; предметный слой не импортирует SDK Google.

## Публикация

`model.ts` описывает состояния `scheduled`, `uploading`, `processing`, `published`, `failed`, `reconcile_required`, `restricted`, независимую ревизию расписания, нумерованные попытки и ручной override. Пара `(clipVersionId, accountId)` имеет не более одной активной или успешной публикации; обычный конфликт не создаёт строку override. Источник истины — PostgreSQL (`migrations/0023_publications.sql`).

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
