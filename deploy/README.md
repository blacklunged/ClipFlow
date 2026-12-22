# Локальные сервисы A01

Создайте `deploy/.env` из `.env.example` и замените демонстрационные пароли. Запуск из корня:

```bash
docker compose --env-file deploy/.env -f deploy/compose.local.yml up -d --wait
docker compose --env-file deploy/.env -f deploy/compose.local.yml ps
```

PostgreSQL, Redis и MinIO доступны только контейнерам сети `backend`; порты хоста не публикуются. Для локального API используйте контейнер в этой сети либо временный одноразовый клиент через `docker compose run`, не открывая БД наружу. Имена сервисов внутри сети: `postgres:5432`, `redis:6379`, `minio:9000`.

Локальный образ MinIO берётся из поддерживаемого сообществом зеркала `pgsty/minio`: прежние публичные `minio/minio` и `quay.io/minio/minio` сейчас не отдаются анонимно. Перед рабочим развёртыванием образ и digest пересматриваются отдельно.

Проверка данных после рестарта: сохраните тестовую строку через `docker compose exec postgres psql`, тестовый ключ через `docker compose exec redis redis-cli`, объект через S3 клиент в сети; выполните `docker compose restart`, дождитесь `up -d --wait` и прочитайте те же значения. `docker compose down` сохраняет именованные тома. `down --volumes` удаляет данные и применять его к рабочим данным нельзя.
