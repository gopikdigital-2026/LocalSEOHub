// Google returns `code`/`state` in the URL of the app's callback page. They are moved out of the
// address bar into this history entry before anything else runs, so no tracker or log sees them.
export const GSC_CALLBACK_PATH = '/oauth/search-console/callback';
const HISTORY_KEY = 'gscOAuthReturn';

export interface GSCOAuthReturn {
  state: string | null;
  code: string | null;
  error: string | null;
}

type Loc = Pick<Location, 'pathname' | 'search'>;
type Hist = Pick<History, 'state' | 'replaceState'>;

export function captureGSCOAuthReturn(loc: Loc = window.location, hist: Hist = window.history): void {
  if (loc.pathname !== GSC_CALLBACK_PATH || !loc.search) return;
  const p = new URLSearchParams(loc.search);
  const value: GSCOAuthReturn = { state: p.get('state'), code: p.get('code'), error: p.get('error') };
  const base = hist.state && typeof hist.state === 'object' ? hist.state : {};
  hist.replaceState({ ...base, [HISTORY_KEY]: value }, '', loc.pathname);
}

const asText = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 2048 ? v : null);

// Single use: the stored values are removed from the history entry as they are read.
export function takeGSCOAuthReturn(hist: Hist = window.history): GSCOAuthReturn | null {
  const current = hist.state && typeof hist.state === 'object' ? hist.state as Record<string, unknown> : null;
  const raw = current?.[HISTORY_KEY];
  if (!current || !raw || typeof raw !== 'object') return null;
  const { [HISTORY_KEY]: _taken, ...rest } = current;
  hist.replaceState(rest, '');
  const r = raw as Record<string, unknown>;
  return { state: asText(r.state), code: asText(r.code), error: asText(r.error) };
}
