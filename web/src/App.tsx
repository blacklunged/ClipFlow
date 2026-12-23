import { useState } from 'react';
import {
  ClipFlowApi,
  manualStep,
  type SessionView,
  type WorkView,
} from './api.js';

const api = new ClipFlowApi();

export function App() {
  const [token, setToken] = useState('');
  const [session, setSession] = useState<SessionView | null>(null);
  const [title, setTitle] = useState('Новая работа');
  const [workId, setWorkId] = useState('');
  const [work, setWork] = useState<WorkView | null>(null);
  const [operation, setOperation] = useState('manualReview');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true);
    setMessage('');
    try {
      await action();
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : 'API недоступен. Повторите запрос позже.',
      );
    } finally {
      setBusy(false);
    }
  }

  const signIn = () =>
    run(async () => {
      setSession(null);
      setWork(null);
      const next = await api.session(token);
      setSession(next);
      setToken('');
      setMessage(`Сеанс открыт для ${next.actorId}.`);
    });
  const create = () =>
    run(async () => {
      if (!session) throw new Error('Сначала откройте сеанс.');
      const next = await api.createWork(title, session.csrfToken);
      setWork(next);
      setWorkId(next.id);
      setMessage(`Работа ${next.id} создана.`);
    });
  const open = () =>
    run(async () => {
      if (!session) throw new Error('Сначала откройте сеанс.');
      setWork(null);
      const next = await api.getWork(workId);
      setWork(next);
      setMessage(`Работа ${next.id} загружена.`);
    });
  const addManual = () =>
    run(async () => {
      if (!session || !work) throw new Error('Сначала откройте работу.');
      const result = manualStep(
        work.id,
        session.actorId,
        operation,
        crypto.randomUUID(),
      );
      const next = await api.importResult(
        work.id,
        work.revision,
        result,
        session.csrfToken,
      );
      setWork(next);
      setMessage(
        `Черновик операции ${result.id} сохранён сервером. Шаг ещё не выполнен.`,
      );
    });
  const exportWork = () =>
    run(async () => {
      if (!session || !work) throw new Error('Сначала откройте работу.');
      const manifest = await api.exportWork(work.id, session.csrfToken);
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(manifest, null, 2)], {
          type: 'application/json',
        }),
      );
      const link = document.createElement('a');
      link.href = url;
      link.download = `${work.id}.json`;
      link.click();
      URL.revokeObjectURL(url);
      setMessage(`Описание работы ${work.id} выгружено.`);
    });

  return (
    <main className="shell">
      <header className="topbar">
        <strong>ClipFlow</strong>
        <span className="badge">Карточка работы · Stage A</span>
      </header>
      <section className="heading">
        <h1>Ручной обмен</h1>
        <p>
          Откройте сеанс и работу, чтобы сохранить или выгрузить черновик
          операции.
        </p>
      </section>
      <div className="columns">
        <section className="panel">
          <h2>Сеанс и работа</h2>
          <label htmlFor="token">Токен оператора</label>
          <input
            id="token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
          <button type="button" disabled={busy || !token} onClick={signIn}>
            Открыть сеанс
          </button>
          <p>Оператор: {session?.actorId ?? 'нет сеанса'}</p>
          <label htmlFor="title">Название новой работы</label>
          <input
            id="title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          <button
            type="button"
            disabled={busy || !session || !title.trim()}
            onClick={create}
          >
            Создать работу
          </button>
          <label htmlFor="work-id">ID работы</label>
          <input
            id="work-id"
            value={workId}
            onChange={(event) => {
              setWorkId(event.target.value);
              setWork(null);
            }}
          />
          <button
            type="button"
            disabled={busy || !session || !workId.trim()}
            onClick={open}
          >
            Открыть работу
          </button>
        </section>
        <section className="panel">
          <h2>Операция</h2>
          <p>
            <strong>Входы:</strong>{' '}
            {work
              ? `${work.title} · редакция ${work.revision}`
              : 'работа не открыта'}
          </p>
          <p>
            <strong>Ручные записи:</strong> {work?.results.length ?? 0}
          </p>
          <p className="warning">
            Автоматическое выполнение недоступно: обработчик и провайдер ASR не
            подключены. Ручной маршрут открыт.
          </p>
          <label htmlFor="operation">Название ручной операции</label>
          <input
            id="operation"
            value={operation}
            onChange={(event) => setOperation(event.target.value)}
          />
          <div className="actions">
            <button type="button" disabled={busy || !work} onClick={addManual}>
              Сохранить черновик
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setMessage('Выполнение недоступно: обработчик не подключён.')
              }
            >
              Выполнить
            </button>
            <button type="button" disabled={busy || !work} onClick={exportWork}>
              Экспортировать
            </button>
          </div>
          <p className="status" role="status">
            {message}
          </p>
        </section>
      </div>
    </main>
  );
}
