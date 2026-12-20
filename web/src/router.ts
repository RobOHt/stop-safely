export type PageRoute = 'lab' | 'report' | 'install' | 'about';

export type LabViewMode = 'safe' | 'baseline' | 'split';

export interface ParsedRoute {
  page: PageRoute;
  scenarioId: string | null;
  mode: LabViewMode | null;
  seed: number | null;
}

export function parseHash(hash: string): ParsedRoute {
  const cleaned = hash.replace(/^#/, '');
  const [pathPartRaw = '/', queryPart = ''] = cleaned.split('?');
  const pathPart = pathPartRaw.startsWith('/') ? pathPartRaw : `/${pathPartRaw}`;

  let page: PageRoute = 'lab';
  if (pathPart === '/report') page = 'report';
  else if (pathPart === '/install') page = 'install';
  else if (pathPart === '/about') page = 'about';

  const params = new URLSearchParams(queryPart);
  const scenarioId = params.get('scenario');
  const rawMode = params.get('mode');
  const mode: LabViewMode | null =
    rawMode === 'safe' || rawMode === 'baseline' || rawMode === 'split' ? rawMode : null;
  const rawSeed = params.get('seed');
  const parsedSeed = rawSeed !== null ? Number(rawSeed) : NaN;
  const seed = Number.isInteger(parsedSeed) && parsedSeed >= 1 ? parsedSeed : null;

  return { page, scenarioId, mode, seed };
}

export function buildHash(
  page: PageRoute,
  params?: { scenario?: string | null; mode?: LabViewMode | null; seed?: number | null },
): string {
  const path = page === 'lab' ? '/' : `/${page}`;
  if (!params) return `#${path}`;
  const qs = new URLSearchParams();
  if (params.scenario) qs.set('scenario', params.scenario);
  if (params.mode) qs.set('mode', params.mode);
  if (params.seed && params.seed !== 1) qs.set('seed', String(params.seed));
  const query = qs.toString();
  return query ? `#${path}?${query}` : `#${path}`;
}

export function navigateHash(hash: string): void {
  if (window.location.hash !== hash) {
    window.location.hash = hash;
  }
}
