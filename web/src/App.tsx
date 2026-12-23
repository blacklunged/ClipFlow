import { useState } from 'react';
import { parseManualResult, type ManualResult } from './manual.js';

const demoWork = {
  id: 'work-demo-1',
  title: 'Пробная сцена',
  source: 'Тестовый исходник, 180 секунд',
  scene: '[120 000, 165 000) мс · момент 140 000 мс',
};

export function App() {
  const [text, setText] = useState(
    '{"kind":"manualNote","note":"Проверить паузу перед шуткой"}',
  );
  const [result, setResult] = useState<ManualResult | null>(null);
  const [message, setMessage] = useState('');

  const addManual = () => {
    try {
      setResult(parseManualResult(text));
      setMessage(
        'Результат добавлен в демонстрационную карточку. Он не сохранён на сервере.',
      );
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Не удалось прочитать JSON.',
      );
    }
  };

  const exportResult = () => {
    if (!result) {
      setMessage('Сначала добавьте ручной результат.');
      return;
    }
    const blob = new Blob(
      [
        JSON.stringify(
          { schemaVersion: 1, workId: demoWork.id, result },
          null,
          2,
        ),
      ],
      { type: 'application/json' },
    );
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${demoWork.id}-manual.json`;
    link.click();
    URL.revokeObjectURL(url);
    setMessage('Демонстрационное описание выгружено.');
  };

  return (
    <main className="shell">
      <header className="topbar">
        <strong>ClipFlow</strong>
        <span className="badge">Демонстрация · без API</span>
      </header>
      <section className="heading">
        <p className="eyebrow">Работа {demoWork.id}</p>
        <h1>{demoWork.title}</h1>
        <p>
          Карточка операции показывает, что уже есть и как продолжить вручную.
        </p>
      </section>
      <div className="columns">
        <section className="panel" aria-labelledby="inputs-title">
          <h2 id="inputs-title">Входы</h2>
          <dl>
            <dt>Исходник</dt>
            <dd>{demoWork.source}</dd>
            <dt>Сцена</dt>
            <dd>{demoWork.scene}</dd>
            <dt>Ручной результат</dt>
            <dd>{result?.note ?? 'Пока не добавлен'}</dd>
          </dl>
        </section>
        <section className="panel" aria-labelledby="operation-title">
          <h2 id="operation-title">Операция: подготовить текст</h2>
          <p className="warning">
            Автоматическое распознавание недоступно: провайдер ASR не настроен.
          </p>
          <p>
            <strong>Недостающее:</strong> текст с временными метками для готовых
            титров.
          </p>
          <label htmlFor="manual-json">Добавить ручную заметку в JSON</label>
          <textarea
            id="manual-json"
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={5}
          />
          <div className="actions">
            <button type="button" onClick={addManual}>
              Добавить результат
            </button>
            <button
              type="button"
              onClick={() =>
                setMessage(
                  'Выполнение недоступно: обработчик и провайдер ASR не подключены. Ручной ввод остаётся доступен.',
                )
              }
            >
              Выполнить
            </button>
            <button type="button" onClick={exportResult}>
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
