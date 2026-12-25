# Локальные сервисы A01

Создайте `deploy/.env` из `.env.example` и замените демонстрационные пароли. Запуск из корня:

```bash
docker compose --env-file deploy/.env -f deploy/compose.local.yml up -d --wait
docker compose --env-file deploy/.env -f deploy/compose.local.yml ps
```

PostgreSQL, Redis и MinIO доступны только контейнерам сети `backend`; порты хоста не публикуются. Для локального API используйте контейнер в этой сети либо временный одноразовый клиент через `docker compose run`, не открывая БД наружу. Имена сервисов внутри сети: `postgres:5432`, `redis:6379`, `minio:9000`.

Перед первым запуском API примените `migrations/0001_works_artifacts.sql` и `migrations/0002_manual_results.sql` к базе `clipflow` через `docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow`. Запускайте файлы по порядку, передавая каждый через stdin. Эти миграции предназначены для пустой базы; повторное применение не предусмотрено.

Для разработки API на Linux можно использовать внутренний IP контейнера PostgreSQL из `docker inspect`. После `pnpm install --frozen-lockfile && pnpm build` задайте `DATABASE_URL` с этим адресом и паролем из локального `deploy/.env`, `CLIPFLOW_OPERATOR_ID` и длинный локальный `CLIPFLOW_OPERATOR_TOKEN`, затем выполните `pnpm start:api`. В другом терминале `pnpm start:web` открывает интерфейс на `http://127.0.0.1:5173` и проксирует `/api` на API по адресу `127.0.0.1:3000`. Значения токена и паролей не добавляйте в Git и журналы. Проверенный автоматический запуск всей связки находится в `test/e2e/integration.sh`.

Фоновый worker запускается командой `pnpm start:worker` с тем же `DATABASE_URL` и каталогами `CLIPFLOW_ARTIFACT_DIR`, `CLIPFLOW_STAGING_DIR`, `CLIPFLOW_UPLOAD_DIR`, что и API. Он обрабатывает фоновое копирование загрузок и экспорт MP4 через FFmpeg. Опрос и владение заданиями настраиваются через `CLIPFLOW_WORKER_POLL_MS`, `CLIPFLOW_WORKER_LEASE_MS` и `CLIPFLOW_WORKER_HEARTBEAT_MS`; heartbeat должен быть меньше lease. Для тяжёлого медиа нужны `CLIPFLOW_FFMPEG_BIN`, `CLIPFLOW_FFPROBE_BIN`, `CLIPFLOW_FFMPEG_TIMEOUT_MS`, `CLIPFLOW_MIN_FREE_DISK_BYTES` и `CLIPFLOW_MEDIA_LOCK_*` (см. `src/infrastructure/process/README.md`). Для остановки достаточно `SIGINT` или `SIGTERM`: незавершённая попытка истечёт и будет повторно захвачена после перезапуска.

Локальный образ MinIO берётся из поддерживаемого сообществом зеркала `pgsty/minio`: прежние публичные `minio/minio` и `quay.io/minio/minio` сейчас не отдаются анонимно. Перед рабочим развёртыванием образ и digest пересматриваются отдельно.

Проверка данных после рестарта: сохраните тестовую строку через `docker compose exec postgres psql`, тестовый ключ через `docker compose exec redis redis-cli`, объект через S3 клиент в сети; выполните `docker compose restart`, дождитесь `up -d --wait` и прочитайте те же значения. `docker compose down` сохраняет именованные тома. `down --volumes` удаляет данные и применять его к рабочим данным нельзя.

`clipyyy` не входит в `deploy/compose.local.yml` и не публикует порт 8000. Закреплённая ревизия, установка, параметры CLI и замеры без OpenRouter описаны в [deploy/clipyyy/README.md](clipyyy/README.md). Его `serve`, UI, Buffer, Pexels и S3 не используются; результат движка подключается к ClipFlow только через адаптер.
