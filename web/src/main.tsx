import React, { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { Workspace } from './workspace.js';
import { MediaPage } from './workspace-media.js';
import { PresetsPage } from './workspace-presets.js';
import { PublishingPage } from './workspace-publishing.js';
import { QueuePage } from './workspace-runs.js';
import '@fontsource-variable/inter';
import './styles.css';
import './workspace.css';

const Workbench = lazy(async () => ({
  default: (await import('./App.js')).App,
}));
const root = document.getElementById('root');
if (!root) throw new Error('Missing root element');
createRoot(root).render(
  <React.StrictMode>
    {window.location.pathname === '/workbench' ? (
      <Suspense fallback={<p role="status">Открываем редактор…</p>}>
        <Workbench />
      </Suspense>
    ) : (
      <Workspace
        renderPage={({ api, csrfToken, section, path }) => {
          if (section === 'media') {
            const tab = path[0] === 'materials' ? 'materials' : undefined;
            return (
              <MediaPage
                api={api}
                csrfToken={csrfToken}
                id={tab ? path[1] : path[0]}
                tab={tab}
              />
            );
          }
          if (section === 'queue')
            return <QueuePage api={api} csrfToken={csrfToken} id={path[0]} />;
          if (section === 'presets')
            return <PresetsPage api={api} csrfToken={csrfToken} path={path} />;
          if (
            section === 'review' ||
            section === 'publications' ||
            section === 'channels'
          )
            return (
              <PublishingPage
                api={api}
                csrfToken={csrfToken}
                page={section}
                id={path[0]}
              />
            );
          return null;
        }}
      />
    )}
  </React.StrictMode>,
);
