import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from './components/Shell';
import { getBasePath } from './lib/api';
import { ModelCatalogContext, useModelCatalogProvider } from './lib/modelCatalog';
import { useLiveStream } from './lib/sse';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { PulsePage } from './pages/PulsePage';
import { SessionsPage } from './pages/SessionsPage';
import { SwarmsPage } from './pages/SwarmsPage';
import { SystemPage } from './pages/SystemPage';

export function App() {
  const { status, version } = useLiveStream();
  const catalogCtx = useModelCatalogProvider(version);
  const basename = getBasePath() || '/';

  return (
    <ModelCatalogContext.Provider value={catalogCtx}>
      <BrowserRouter basename={basename}>
        <Shell streamStatus={status} streamVersion={version}>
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
        </Shell>
      </BrowserRouter>
    </ModelCatalogContext.Provider>
  );
}
