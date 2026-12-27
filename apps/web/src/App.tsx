import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from './components/Shell';
import { getBasePath } from './lib/api';
import { ModelCatalogContext, useModelCatalogProvider } from './lib/modelCatalog';
import { useLiveStream } from './lib/sse';
import { PulsePage } from './pages/PulsePage';
import { SessionsPage } from './pages/SessionsPage';

const AnalyticsPage = lazy(() =>
  import('./pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })),
);
const SwarmsPage = lazy(() =>
  import('./pages/SwarmsPage').then((m) => ({ default: m.SwarmsPage })),
);
const SystemPage = lazy(() =>
  import('./pages/SystemPage').then((m) => ({ default: m.SystemPage })),
);

function RouteLoadingHairline() {
  return (
    <div className="cold-loading-bar-wrap" role="status" aria-label="Loading page">
      <div className="cold-loading-bar" />
    </div>
  );
}

export function App() {
  const { status, version } = useLiveStream();
  const catalogCtx = useModelCatalogProvider(version);
  const basename = getBasePath() || '/';

  return (
    <ModelCatalogContext.Provider value={catalogCtx}>
      <BrowserRouter basename={basename}>
        <Shell streamStatus={status} streamVersion={version}>
          <Suspense fallback={<RouteLoadingHairline />}>
            <Routes>
              <Route path="/" element={<PulsePage streamVersion={version} />} />
              <Route path="/sessions" element={<SessionsPage streamVersion={version} />} />
              <Route path="/sessions/:id" element={<SessionsPage streamVersion={version} />} />
              <Route path="/swarms" element={<SwarmsPage streamVersion={version} />} />
              <Route path="/swarms/:id" element={<SwarmsPage streamVersion={version} />} />
              <Route path="/analytics" element={<AnalyticsPage streamVersion={version} />} />
              <Route path="/system" element={<SystemPage streamVersion={version} />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </Shell>
      </BrowserRouter>
    </ModelCatalogContext.Provider>
  );
}
