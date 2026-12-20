import { useEffect, useState } from 'react';
import { AboutView } from './components/AboutView';
import { Header } from './components/Header';
import { InstallView } from './components/InstallView';
import { LabView } from './components/LabView';
import { ReportView } from './components/ReportView';
import { type ParsedRoute, parseHash } from './router';

export function App() {
  const [route, setRoute] = useState<ParsedRoute>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseHash(window.location.hash));
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return (
    <div className="app-shell">
      <Header currentPage={route.page} />

      <main className="main-content">
        {route.page === 'lab' && (
          <LabView
            initialScenarioId={route.scenarioId}
            initialMode={route.mode}
            initialSeed={route.seed}
          />
        )}
        {route.page === 'report' && <ReportView />}
        {route.page === 'install' && <InstallView />}
        {route.page === 'about' && <AboutView />}
      </main>

      <footer className="site-footer">
        <div className="footer-inner">
          <span>
            Stop Safely runs the real engine and adapters in the browser against wire level
            simulators for fictional store Northwind Outfitters.
          </span>
          <span>
            Independent project, not affiliated with or endorsed by Gorgias, Shopify, or ShipBob.
          </span>
        </div>
      </footer>
    </div>
  );
}
