# Запуск ClipFlow

## Веб-стенд одной командой

На Linux с Git, Docker и Docker Compose v2 из корня checkout выполните:

```bash
./tools/deploy.sh
```

Откройте `http://127.0.0.1:3000`. Токен для входа находится в
`CLIPFLOW_OPERATOR_TOKEN` в `deploy/.env`. При первом запуске скрипт создаёт
этот файл со случайными значениями и правами `0600`. Повторные запуски
используют тот же файл и тома. API раздаёт веб-сборку и обслуживает
`/api/v1` на том же адресе.

Скрипт собирает образ, запускает PostgreSQL и Redis, применяет миграции,
подготавливает закреплённую Whisper small и модель кадрирования MediaPipe,
затем ждёт готовности API и worker. Первая сборка и загрузка моделей
требуют доступа к реестрам пакетов, GitHub, Hugging Face и Google Cloud
Storage. Модели сохраняются в томе приложения. PostgreSQL и Redis работают
в закрытой сети Compose.

- Для ручного монтажа и рендера без загрузки моделей выполните
  `CLIPFLOW_PREPARE_MODEL=0 ./tools/deploy.sh`.
- Для отбора шуток добавьте `OPENROUTER_API_KEY` в `deploy/.env` и повторите
  запуск. Ключ получает API. Загрузка моделей и локальная транскрипция
  выполняются без платного вызова.
- `./tools/deploy.sh ps` показывает контейнеры, `./tools/deploy.sh logs`
  выводит журналы, `./tools/deploy.sh stop` останавливает стенд с сохранением данных.
- Для независимого стенда задайте отдельные `CLIPFLOW_DEPLOY_PROJECT`,
  `CLIPFLOW_DEPLOY_ENV` и `CLIPFLOW_API_PORT` и используйте те же значения
  в последующих командах. Порог свободного диска для медиа задаётся
  `CLIPFLOW_MIN_FREE_DISK_BYTES` (по умолчанию 10 ГиБ).
- Для длинных исходников можно задать в `deploy/.env`
  `CLIPFLOW_MAX_UPLOAD_BYTES` и `CLIPFLOW_REMOTE_MAX_BYTES`. По умолчанию
  загрузка через браузер ограничена 512 МиБ, а серверный импорт по ссылке — 2 ГиБ.
- Если на Linux сетевой доступ к реестру нарушен только внутри Docker
  bridge, можно повторить сборку через
  `CLIPFLOW_BUILD_NETWORK=host ./tools/deploy.sh`. Сеть работающих сервисов
  остаётся заданной в Compose.

Мигратор применяет пронумерованные SQL-файлы в одной транзакции и записывает
их в `clipflow_schema_migrations`. Если база ранее разворачивалась вручную,
скрипт обнаружит схему без истории и остановится. Для такого стенда сохраните
резервную копию и сверьте установленные миграции перед переносом. Ручной
способ через `compose.release.yml` описан ниже.

## Первый запуск на VPS

Используйте тот же скрипт из checkout с конфигурацией развёртывания.
Когда появится опубликованный и проверенный digest, образ можно будет
скачать из registry без сборки на VPS:

```bash
CLIPFLOW_IMAGE='ghcr.io/blacklunged/clipflow@sha256:<digest>' ./tools/deploy.sh
```

Для приватного registry сначала настройте доступ Docker. Сохраните
`deploy/.env` и тома базы и приложения между обновлениями. Перед
обновлением с миграциями снимите резервную копию и остановите прежнюю
версию через `./tools/deploy.sh stop`.

Для первой проверки оставьте порт привязанным к loopback и откройте
SSH-туннель с компьютера оператора:

```bash
ssh -L 3000:127.0.0.1:3000 user@vps
```

Если нужен постоянный внешний доступ, настройте TLS-прокси перед
`127.0.0.1:3000`. Для загрузок через прокси учитывайте размер части
(по умолчанию до 8 МиБ) и тайм-ауты медиаопераций.

## Ручной запуск и выпуск образа

## Единый образ API и worker

Корневой `Dockerfile` собирает Node.js-приложение, закреплённый `clipyyy`
`fb45e2b`, FFmpeg с libass и кириллические шрифты Lato/DejaVu Sans. API и
worker используют один и тот же образ с командами `node dist/main.js` и
`node dist/worker.js`; `deploy/compose.release.yml` задаёт основные сервисы,
общие тома и закрытую сеть для PostgreSQL и Redis.

Подготовка образа и release gate проверены локально. Образ ещё не опубликован
в registry, а `07.04–07.07` не развёрнуты: для серверного пилота нужны
отдельное разрешение, доступ к выбранному провайдеру и параметры окружения.

```bash
commit="$(git rev-parse HEAD)"
docker build --build-arg "CLIPFLOW_REVISION=${commit}" -t "clipflow:${commit}" .
bash test/e2e/image-smoke.sh "clipflow:${commit}" "${commit}"
```

Smoke-проверка запускает роли из одного образа, применяет миграции, проверяет
шрифты, libass, `clipyyy`, готовность API/worker и выполняет фоновый
вертикальный рендер через worker. `GET /health` проверяет доступ к таблице
`works` и возвращает `503` при недоступной БД; `GET /health/live` проверяет
только процесс API. Worker создаёт `CLIPFLOW_WORKER_READY_FILE` после
проверки доступности схемы и удаляет его при штатной остановке.

### Проверка выпуска и digest

`tools/release-image.sh` выполняет release gate на чистом checkout текущего
коммита: собирает образ с точной меткой ревизии, запускает `image-smoke.sh` и
только после успешного тестового рендера публикует образ, если явно передан
`--publish`. При ошибке сборки или smoke публикация не запускается.

```bash
bash tools/release-image.sh
bash tools/release-image.sh --publish ghcr.io/blacklunged/clipflow
```

Перед публикацией должны быть выданы отдельное разрешение и доступ к registry.
Скрипт отправляет неизменяемый тег с полным SHA коммита и печатает адрес для
развёртывания в формате `repository@sha256:...`. Для Compose используйте
именно digest, а не тег:

```bash
export CLIPFLOW_IMAGE='ghcr.io/blacklunged/clipflow@sha256:<digest>'
docker compose --env-file deploy/.env -f deploy/compose.release.yml up -d --wait
```

Ручной workflow `.github/workflows/release.yml` проверяет точный `github.sha`
и по умолчанию только собирает и тестирует образ. Публикация в GHCR включается
отдельным флажком `publish`; digest и адрес развёртывания записываются в summary
запуска. Автоматических публикаций из CI нет.

`deploy/compose.release.yml` не публикует PostgreSQL и Redis. API по умолчанию
привязан к `127.0.0.1`; перед внешним пилотом доступ оператора должен идти
через TLS-прокси и firewall, а не через прямой порт БД. Секреты задаются в
защищённом `.env`, а не в Git и не в командной строке.

Создайте `deploy/.env` из `.env.example` и замените демонстрационные пароли. Запуск из корня:

```bash
docker compose --env-file deploy/.env -f deploy/compose.local.yml up -d --wait
docker compose --env-file deploy/.env -f deploy/compose.local.yml ps
```

PostgreSQL, Redis и MinIO доступны только контейнерам сети `backend`; порты хоста не публикуются. Для локального API используйте контейнер в этой сети либо временный одноразовый клиент через `docker compose run`, не открывая БД наружу. Имена сервисов внутри сети: `postgres:5432`, `redis:6379`, `minio:9000`.

Перед первым запуском API на пустой локальной базе примените все пронумерованные миграции по порядку:

```bash
set -e
for migration in migrations/[0-9][0-9][0-9][0-9]_*.sql; do
  docker compose --env-file deploy/.env -f deploy/compose.local.yml \
    exec -T postgres psql -v ON_ERROR_STOP=1 -U clipflow -d clipflow < "$migration"
done
```

Для обновления существующей базы применяйте только ещё не выполненные миграции.

Для разработки API на Linux можно использовать внутренний IP контейнера PostgreSQL из `docker inspect`. После `pnpm install --frozen-lockfile && pnpm build` задайте `DATABASE_URL` с этим адресом и паролем из локального `deploy/.env`, `CLIPFLOW_OPERATOR_ID` и длинный локальный `CLIPFLOW_OPERATOR_TOKEN`, затем выполните `pnpm start:api`. В другом терминале `pnpm start:web` открывает интерфейс на `http://127.0.0.1:5173` и проксирует `/api` на API по адресу `127.0.0.1:3000`. Значения токена и паролей не добавляйте в Git и журналы. Проверенный автоматический запуск всей связки находится в `test/e2e/integration.sh`.

Фоновый worker запускается командой `pnpm start:worker` с тем же `DATABASE_URL` и каталогами `CLIPFLOW_ARTIFACT_DIR`, `CLIPFLOW_STAGING_DIR`, `CLIPFLOW_UPLOAD_DIR`, что и API. Он обрабатывает фоновое копирование загрузок и экспорт MP4 через FFmpeg. Опрос и владение заданиями настраиваются через `CLIPFLOW_WORKER_POLL_MS`, `CLIPFLOW_WORKER_LEASE_MS` и `CLIPFLOW_WORKER_HEARTBEAT_MS`; heartbeat должен быть меньше lease. Для тяжёлого медиа нужны `CLIPFLOW_FFMPEG_BIN`, `CLIPFLOW_FFPROBE_BIN`, `CLIPFLOW_FFMPEG_TIMEOUT_MS`, `CLIPFLOW_MIN_FREE_DISK_BYTES` и `CLIPFLOW_MEDIA_LOCK_*` (см. `src/infrastructure/process/README.md`). Для остановки достаточно `SIGINT` или `SIGTERM`: незавершённая попытка истечёт и будет повторно захвачена после перезапуска.

Локальный образ MinIO берётся из поддерживаемого сообществом зеркала `pgsty/minio`: прежние публичные `minio/minio` и `quay.io/minio/minio` сейчас не отдаются анонимно. Перед рабочим развёртыванием образ и digest пересматриваются отдельно.

Проверка данных после рестарта: сохраните тестовую строку через `docker compose exec postgres psql`, тестовый ключ через `docker compose exec redis redis-cli`, объект через S3 клиент в сети; выполните `docker compose restart`, дождитесь `up -d --wait` и прочитайте те же значения. `docker compose down` сохраняет именованные тома. `down --volumes` удаляет данные и применять его к рабочим данным нельзя.

`clipyyy` не входит в `deploy/compose.local.yml` и не публикует порт 8000. Закреплённая ревизия, установка, параметры CLI и замеры без OpenRouter описаны в [deploy/clipyyy/README.md](clipyyy/README.md). Его `serve`, UI, Buffer, Pexels и S3 не используются; результат движка подключается к ClipFlow только через адаптер.

## Резервная копия и проверка восстановления

1. Дождитесь окончания операций и остановите API и worker. Зафиксируйте digest образа, конфигурацию путей, ID выбранных работ и редакций, ID и SHA-256 одобренных MP4. Сохраните конфигурацию с секретами в защищённом хранилище отдельно от обычного журнала проверки.
2. Снимите `pg_dump -Fc -U clipflow -d clipflow` через контейнер PostgreSQL и архив каталога принятых файлов `/data/artifacts` из того же состояния. Для настроенного внешнего объектного хранилища отдельно сохраните используемые объекты и их версии. Запишите SHA-256 файлов резервной копии и проверьте суммы перед восстановлением.
3. Используйте отдельный Compose-проект, пустую PostgreSQL и отдельный том приложения. Примените дамп командой `pg_restore --exit-on-error --no-owner -U clipflow -d clipflow`. Верните файлы в тот же абсолютный путь внутри контейнера. Реестр хранит пути принятых объектов, поэтому при восстановлении важны и содержимое, и путь.
4. Запустите тот же выпуск и прочитайте через API сохранённый SRT, MP4 и решение по конкретной версии ещё до установки модели. Сверьте ID и SHA-256 скачанных файлов. Подключите закреплённый Whisper small, повторите ранее покрытый диапазон с новым ключом идемпотентности и проверьте, что вернулась та же редакция с нулевыми метриками ASR и прямым расходом 0 USD.
