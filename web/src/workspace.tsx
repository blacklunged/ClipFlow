import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, ClipFlowApi, type SessionView } from './api.js';
import {
  WorkspaceIcon,
  workspaceError,
  workspaceSections,
} from './workspace-ui.js';

const api = new ClipFlowApi();

export function Workspace({
  renderPage,
}: {
  renderPage: (context: {
    api: ClipFlowApi;
    csrfToken: string;
    section: (typeof workspaceSections)[number]['icon'];
    path: readonly string[];
  }) => React.ReactNode;
}) {
  const [session, setSession] = useState<SessionView | null>();
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [page, ...rest] = window.location.pathname.slice(1).split('/');
  const path = rest.filter(Boolean).map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
  const active =
    workspaceSections.find(({ icon }) => icon === page) ?? workspaceSections[0];

  useEffect(() => {
    const controller = new AbortController();
    api
      .currentSession(controller.signal)
      .then(setSession, (reason: unknown) => {
        if (controller.signal.aborted) return;
        if (!(reason instanceof ApiError && reason.status === 401))
          setError(workspaceError(reason));
        setSession(null);
      });
    return () => controller.abort();
  }, []);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      setSession(await api.session(token));
      setToken('');
    } catch (reason) {
      setError(
        reason instanceof ApiError && reason.status === 401
          ? 'Проверьте токен оператора.'
          : workspaceError(reason),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="workspace">
      {session ? (
        <>
          <a className="workspace-skip" href="#workspace-main">
            К рабочей области
          </a>
          <aside className="workspace-sidebar">
            <a className="workspace-brand" href="/media">
              <span>
                <WorkspaceIcon name="logo" />
              </span>{' '}
              ClipFlow
            </a>
            <button
              type="button"
              className="workspace-menu"
              ref={menuButton}
              aria-label="Меню"
              aria-expanded={menu}
              aria-controls="workspace-nav"
              onClick={() => setMenu(!menu)}
            >
              <WorkspaceIcon name="menu" />
            </button>
            <nav
              id="workspace-nav"
              className={menu ? 'workspace-nav is-open' : 'workspace-nav'}
              aria-label="Рабочие разделы"
              onKeyDown={(event) => {
                if (event.key === 'Escape' && menu) {
                  setMenu(false);
                  menuButton.current?.focus();
                }
              }}
            >
              {workspaceSections.map(({ path, label, icon }) => (
                <a
                  key={path}
                  href={path}
                  aria-current={active.path === path ? 'page' : undefined}
                >
                  <WorkspaceIcon name={icon} />
                  {label}
                </a>
              ))}
            </nav>
            <div className="workspace-operator" title={session.actorId}>
              <span aria-hidden="true">
                {session.actorId.slice(0, 1).toUpperCase()}
              </span>
              <strong>{session.actorId}</strong>
            </div>
          </aside>
          <main className="workspace-main" id="workspace-main">
            {path.length > 0 && (
              <nav className="workspace-breadcrumb" aria-label="Путь">
                <a href={active.path}>{active.label}</a>
                <span aria-hidden="true">/</span>
                {active.icon === 'media' && path[0] === 'materials'
                  ? 'Материалы'
                  : path[0] === 'new'
                    ? 'Новая запись'
                    : 'Карточка'}
              </nav>
            )}
            {renderPage({
              api,
              csrfToken: session.csrfToken,
              section: active.icon,
              path,
            })}
          </main>
        </>
      ) : (
        <main className="workspace-login">
          <div className="workspace-panel">
            <div className="workspace-brand">
              <span>
                <WorkspaceIcon name="logo" />
              </span>{' '}
              ClipFlow
            </div>
            {session === undefined ? (
              <p role="status">Проверяем сеанс…</p>
            ) : (
              <form onSubmit={signIn}>
                <h1>Вход в ClipFlow</h1>
                <label htmlFor="access-token">Токен оператора</label>
                <input
                  id="access-token"
                  type="password"
                  autoComplete="current-password"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                />
                {error && (
                  <p className="workspace-error" role="alert">
                    {error}
                  </p>
                )}
                <button
                  type="submit"
                  className="workspace-primary"
                  disabled={busy || !token.trim()}
                >
                  {busy ? 'Вход…' : 'Открыть сеанс'}
                </button>
              </form>
            )}
          </div>
        </main>
      )}
    </div>
  );
}
