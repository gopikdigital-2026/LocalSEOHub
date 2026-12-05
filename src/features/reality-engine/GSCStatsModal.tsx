import { useEffect, useState } from 'react';
import { X, Loader2, AlertCircle, AlertTriangle, Info, RefreshCw, BarChart3, Search } from 'lucide-react';
import { formatRelativeTime } from './engine';
import { gscErrorMessage, gscPropertyName } from './gscStatus';
import { type GSCStats, formatGSCDate, gscRangeDays, resolveGSCStatsView, summarizeGSCDaily } from './gscStats';
import { loadGSCStats } from './gscStatsRepository';
import { GSCDailyChart, GSCKpis, GSCTopTable } from './GSCStatsCharts';

type Lang = 'es' | 'en';

const COPY = {
  es: {
    title: 'Estadísticas de Search Console',
    loading: 'Cargando estadísticas…',
    loadError: 'No pudimos cargar las estadísticas. Inténtalo de nuevo.',
    retry: 'Reintentar',
    close: 'Cerrar',
    noProperty: 'Selecciona primero una propiedad de Search Console en su tarjeta.',
    neverTitle: 'Aún no hay ninguna sincronización',
    neverBody: 'Sincroniza para traer de Google los últimos 28 días completos de esta propiedad.',
    syncNow: 'Sincronizar ahora',
    syncing: 'Sincronizando con Google…',
    syncingBody: 'Estamos leyendo tus datos de Google. Esta vista se actualizará al terminar.',
    noDataTitle: 'Todavía sin estadísticas',
    noData: 'Google todavía no dispone de estadísticas para esta propiedad. Puedes volver a sincronizar dentro de unos días.',
    failedTitle: 'La sincronización no se completó',
    period: (from: string, to: string, days: number) => `${from} – ${to} · ${days} días completos`,
    syncedAt: (when: string) => `Sincronizado ${when}`,
    staleFailed: 'La última sincronización falló. Mostramos los últimos datos disponibles, del periodo indicado.',
    staleNoData: 'La última sincronización no recibió estadísticas de Google. Mostramos los últimos datos disponibles, del periodo indicado.',
    refreshing: 'Hay una sincronización en curso; mientras tanto mostramos los últimos datos disponibles.',
    source: 'Datos de Google Search Console: clics desde los resultados de búsqueda de Google. No equivalen a visitas de Google Analytics.',
  },
  en: {
    title: 'Search Console statistics',
    loading: 'Loading statistics…',
    loadError: 'We could not load the statistics. Please try again.',
    retry: 'Try again',
    close: 'Close',
    noProperty: 'Select a Search Console property on its card first.',
    neverTitle: 'No sync yet',
    neverBody: 'Sync to bring the last 28 complete days of this property from Google.',
    syncNow: 'Sync now',
    syncing: 'Syncing with Google…',
    syncingBody: 'We are reading your data from Google. This view will update when it finishes.',
    noDataTitle: 'No statistics yet',
    noData: 'Google has no statistics for this property yet. You can sync again in a few days.',
    failedTitle: 'The sync did not complete',
    period: (from: string, to: string, days: number) => `${from} – ${to} · ${days} complete days`,
    syncedAt: (when: string) => `Synced ${when}`,
    staleFailed: 'The latest sync failed. We are showing the latest available data, for the period shown.',
    staleNoData: 'The latest sync received no statistics from Google. We are showing the latest available data, for the period shown.',
    refreshing: 'A sync is running; meanwhile we show the latest available data.',
    source: 'Google Search Console data: clicks from Google search results. These are not Google Analytics visits.',
  },
};

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; stats: GSCStats | null };

const primaryBtn = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-v2-lg text-v2-xs font-semibold bg-v2-primary-600 text-white hover:bg-v2-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors';

function EmptyState({ icon, title, body, tone = 'neutral', children }: {
  icon: React.ReactNode;
  title: string;
  body: string;
  tone?: 'neutral' | 'info' | 'error';
  children?: React.ReactNode;
}) {
  const tones = {
    neutral: 'bg-v2-neutral-100 text-v2-text-tertiary',
    info: 'bg-v2-secondary-50 text-v2-secondary-600',
    error: 'bg-v2-error-50 text-v2-error-500',
  };
  return (
    <div className="flex flex-col items-center text-center py-10 px-4" data-testid="gsc-stats-empty">
      <span className={`w-12 h-12 rounded-full flex items-center justify-center mb-4 ${tones[tone]}`}>{icon}</span>
      <h3 className="text-v2-sm font-semibold text-v2-text-primary">{title}</h3>
      {body && <p className="mt-1.5 text-v2-xs text-v2-text-secondary leading-relaxed max-w-sm">{body}</p>}
      {children && <div className="mt-5">{children}</div>}
    </div>
  );
}

export function GSCStatsModal({ businessId, lang, runKey, syncing, onSync, onClose }: {
  businessId: string;
  lang: Lang;
  runKey: string;
  syncing: boolean;
  onSync?: () => void;
  onClose: () => void;
}) {
  const t = COPY[lang];
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    loadGSCStats(businessId)
      .then((stats) => { if (!cancelled) setLoad({ kind: 'ready', stats }); })
      .catch(() => { if (!cancelled) setLoad({ kind: 'error' }); });
    return () => { cancelled = true; };
  }, [businessId, runKey, attempt]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const stats = load.kind === 'ready' ? load.stats : null;
  const view = stats ? resolveGSCStatsView(stats) : null;
  const showData = view?.kind === 'data' && stats?.dataRun ? stats.dataRun : null;

  const syncButton = onSync && (
    <button onClick={onSync} disabled={syncing} className={primaryBtn}>
      {syncing ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
      {syncing ? t.syncing : t.syncNow}
    </button>
  );

  let body: React.ReactNode;
  if (load.kind === 'loading') {
    body = <div className="flex items-center justify-center gap-2 py-16 text-v2-xs text-v2-text-secondary"><Loader2 size={16} className="animate-spin" />{t.loading}</div>;
  } else if (load.kind === 'error') {
    body = (
      <EmptyState icon={<AlertCircle size={20} />} tone="error" title={t.loadError} body="">
        <button onClick={() => { setLoad({ kind: 'loading' }); setAttempt((a) => a + 1); }} className={primaryBtn}><RefreshCw size={13} />{t.retry}</button>
      </EmptyState>
    );
  } else if (!stats || !view) {
    body = <EmptyState icon={<Search size={20} />} title={t.noProperty} body="" />;
  } else if (view.kind === 'never_synced') {
    body = <EmptyState icon={<BarChart3 size={20} />} title={t.neverTitle} body={t.neverBody}>{syncButton}</EmptyState>;
  } else if (view.kind === 'syncing') {
    body = <EmptyState icon={<Loader2 size={20} className="animate-spin" />} tone="info" title={t.syncing} body={t.syncingBody} />;
  } else if (view.kind === 'no_data') {
    body = <EmptyState icon={<Info size={20} />} tone="info" title={t.noDataTitle} body={t.noData} />;
  } else if (view.kind === 'failed') {
    body = <EmptyState icon={<AlertCircle size={20} />} tone="error" title={t.failedTitle} body={gscErrorMessage(view.errorCode, lang)}>{syncButton}</EmptyState>;
  } else if (showData && stats) {
    const notice = view.stale?.reason === 'failed'
      ? { tone: 'warning', text: `${t.staleFailed} ${gscErrorMessage(view.stale.errorCode, lang)}` }
      : view.stale?.reason === 'no_data' ? { tone: 'warning', text: t.staleNoData }
      : view.syncing ? { tone: 'info', text: t.refreshing }
      : null;
    body = (
      <div className="space-y-4" data-testid="gsc-stats-data">
        {notice && (
          <div className={`flex items-start gap-2 p-3 rounded-v2-lg ${notice.tone === 'warning' ? 'bg-v2-warning-50' : 'bg-v2-secondary-50'}`} data-testid="gsc-stats-notice">
            {notice.tone === 'warning'
              ? <AlertTriangle size={14} className="mt-0.5 shrink-0 text-v2-warning-600" />
              : <Loader2 size={14} className="mt-0.5 shrink-0 text-v2-secondary-600 animate-spin" />}
            <p className={`text-[11px] leading-relaxed ${notice.tone === 'warning' ? 'text-v2-warning-700' : 'text-v2-secondary-700'}`}>{notice.text}</p>
          </div>
        )}
        <GSCKpis totals={summarizeGSCDaily(stats.daily)} lang={lang} />
        <GSCDailyChart daily={stats.daily} rangeStart={showData.rangeStart} rangeEnd={showData.rangeEnd} lang={lang} />
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <GSCTopTable kind="query" rows={stats.queries} lang={lang} />
          <GSCTopTable kind="page" rows={stats.pages} lang={lang} />
        </div>
        <p className="flex items-start gap-1.5 text-[11px] text-v2-text-tertiary leading-relaxed">
          <Info size={12} className="mt-0.5 shrink-0" />{t.source}
        </p>
      </div>
    );
  }

  const subtitle = showData
    ? t.period(formatGSCDate(showData.rangeStart, lang), formatGSCDate(showData.rangeEnd, lang, true), gscRangeDays(showData.rangeStart, showData.rangeEnd).length)
    : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gsc-stats-title"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full sm:max-w-4xl bg-v2-neutral-50 rounded-t-v2-xl sm:rounded-v2-xl shadow-v2-xl max-h-[92vh] sm:max-h-[90vh] flex flex-col">
        <div className="flex items-start justify-between gap-3 p-4 sm:p-5 bg-white border-b border-v2-border rounded-t-v2-xl">
          <div className="min-w-0">
            <h2 id="gsc-stats-title" className="text-v2-base font-semibold text-v2-text-primary">{t.title}</h2>
            {stats && (
              <p className="text-v2-xs text-v2-text-secondary mt-1 flex items-center gap-1.5 min-w-0">
                <Search size={11} className="shrink-0" />
                <span className="font-medium text-v2-text-primary truncate" title={stats.siteUrl} data-testid="gsc-stats-property">{gscPropertyName(stats.siteUrl)}</span>
              </p>
            )}
            {subtitle && (
              <p className="text-[11px] text-v2-text-tertiary mt-1">
                {subtitle}{showData?.finishedAt ? ` · ${t.syncedAt(formatRelativeTime(showData.finishedAt))}` : ''}
              </p>
            )}
          </div>
          <button onClick={onClose} className="p-1.5 -m-1 rounded-v2-md text-v2-text-tertiary hover:text-v2-text-primary hover:bg-v2-neutral-100 transition-colors" aria-label={t.close}>
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto p-4 sm:p-5">{body}</div>
      </div>
    </div>
  );
}
