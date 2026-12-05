import { useCallback, useEffect, useState } from 'react';
import { X, Loader2, Check, Globe, Link2, AlertCircle, AlertTriangle, RefreshCw, SearchX } from 'lucide-react';
import { listGSCProperties, selectGSCProperty, type GSCProperty } from './engine';
import { GSC_PERMISSION_LABELS, GSC_TYPE_LABELS, gscErrorMessage, gscPropertyName } from './gscStatus';

type Lang = 'es' | 'en';

const COPY = {
  es: {
    title: 'Seleccionar propiedad',
    hint: 'Elige la propiedad de Search Console que corresponde a este negocio.',
    loading: 'Cargando tus propiedades de Search Console…',
    emptyTitle: 'Tu cuenta de Google no tiene propiedades',
    emptyHint: 'Añade o verifica tu web en Google Search Console y vuelve a cargar la lista.',
    reload: 'Volver a cargar',
    retry: 'Reintentar',
    current: 'Actual',
    cancel: 'Cancelar',
    confirm: 'Vincular propiedad',
    back: 'Volver',
    changeTitle: '¿Cambiar la propiedad vinculada?',
    changeBody: (from: string, to: string) => `Vas a sustituir ${from} por ${to}. Los datos obtenidos de la propiedad anterior dejarán de corresponder a la propiedad seleccionada y se volverá a sincronizar desde cero.`,
    changeConfirm: 'Sí, cambiar propiedad',
  },
  en: {
    title: 'Select property',
    hint: 'Choose the Search Console property that belongs to this business.',
    loading: 'Loading your Search Console properties…',
    emptyTitle: 'Your Google account has no properties',
    emptyHint: 'Add or verify your website in Google Search Console, then reload the list.',
    reload: 'Reload',
    retry: 'Try again',
    current: 'Current',
    cancel: 'Cancel',
    confirm: 'Link property',
    back: 'Back',
    changeTitle: 'Change the linked property?',
    changeBody: (from: string, to: string) => `You are replacing ${from} with ${to}. Data from the previous property will no longer match the selected property, and syncing will start again from scratch.`,
    changeConfirm: 'Yes, change property',
  },
};

type Load = { kind: 'loading' } | { kind: 'error'; code: string } | { kind: 'ready'; properties: GSCProperty[] };

export function GSCPropertySelectModal({ businessId, lang, onSelected, onClose }: {
  businessId: string;
  lang: Lang;
  onSelected: () => void;
  onClose: () => void;
}) {
  const t = COPY[lang];
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [chosen, setChosen] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const fetchList = useCallback(async () => {
    setLoad({ kind: 'loading' });
    setSaveError(null);
    setConfirming(false);
    const result = await listGSCProperties(businessId);
    if (result.status === 'error') {
      setLoad({ kind: 'error', code: result.code });
      return;
    }
    setLoad({ kind: 'ready', properties: result.properties });
    const current = result.properties.find(p => p.selected);
    setChosen(current?.siteUrl ?? result.properties.find(p => p.usable)?.siteUrl ?? null);
  }, [businessId]);

  useEffect(() => { void fetchList(); }, [fetchList]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !saving) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, saving]);

  const properties = load.kind === 'ready' ? load.properties : [];
  const current = properties.find(p => p.selected) ?? null;
  const chosenProperty = properties.find(p => p.siteUrl === chosen) ?? null;
  const isChange = !!current && !!chosenProperty && current.siteUrl !== chosenProperty.siteUrl;
  const unchanged = !!current && current.siteUrl === chosen;

  const save = async () => {
    if (!chosenProperty || !chosenProperty.usable) return;
    if (isChange && !confirming) { setConfirming(true); return; }
    setSaving(true);
    setSaveError(null);
    const result = await selectGSCProperty(businessId, chosenProperty.siteUrl);
    setSaving(false);
    if (result.status === 'selected') { onSelected(); return; }
    setConfirming(false);
    setSaveError(gscErrorMessage(result.code, lang));
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="gsc-property-title"
      onClick={(e) => { if (e.target === e.currentTarget && !saving) onClose(); }}
    >
      <div className="w-full sm:max-w-lg bg-white rounded-t-v2-xl sm:rounded-v2-xl shadow-v2-lg max-h-[85vh] flex flex-col">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-v2-border">
          <div>
            <h2 id="gsc-property-title" className="text-v2-base font-semibold text-v2-text-primary">{confirming ? t.changeTitle : t.title}</h2>
            {!confirming && <p className="text-v2-xs text-v2-text-tertiary mt-1 leading-relaxed">{t.hint}</p>}
          </div>
          <button onClick={onClose} disabled={saving} className="p-1.5 rounded-v2-md text-v2-text-tertiary hover:bg-v2-neutral-100 transition-colors" aria-label={t.cancel}>
            <X size={16} />
          </button>
        </div>

        <div className="overflow-y-auto flex-1">
          {load.kind === 'loading' && (
            <div className="flex flex-col items-center justify-center gap-3 py-12 px-6 text-center">
              <Loader2 size={20} className="animate-spin text-v2-primary-600" />
              <p className="text-v2-xs text-v2-text-secondary">{t.loading}</p>
            </div>
          )}

          {load.kind === 'error' && (
            <div className="flex flex-col items-center gap-3 py-10 px-6 text-center">
              <span className="w-10 h-10 rounded-full bg-v2-error-50 text-v2-error-500 flex items-center justify-center"><AlertCircle size={18} /></span>
              <p className="text-v2-xs text-v2-text-secondary max-w-sm leading-relaxed">{gscErrorMessage(load.code, lang)}</p>
              <button onClick={() => void fetchList()} className="flex items-center gap-1.5 px-3 py-1.5 rounded-v2-lg text-v2-xs font-semibold border border-v2-border text-v2-text-secondary hover:bg-v2-neutral-50 transition-colors">
                <RefreshCw size={13} />{t.retry}
              </button>
            </div>
          )}

          {load.kind === 'ready' && properties.length === 0 && (
            <div className="flex flex-col items-center gap-3 py-10 px-6 text-center">
              <span className="w-10 h-10 rounded-full bg-v2-neutral-100 text-v2-text-tertiary flex items-center justify-center"><SearchX size={18} /></span>
              <p className="text-v2-sm font-semibold text-v2-text-primary">{t.emptyTitle}</p>
              <p className="text-v2-xs text-v2-text-secondary max-w-sm leading-relaxed">{t.emptyHint}</p>
              <button onClick={() => void fetchList()} className="flex items-center gap-1.5 px-3 py-1.5 rounded-v2-lg text-v2-xs font-semibold border border-v2-border text-v2-text-secondary hover:bg-v2-neutral-50 transition-colors">
                <RefreshCw size={13} />{t.reload}
              </button>
            </div>
          )}

          {load.kind === 'ready' && properties.length > 0 && confirming && current && chosenProperty && (
            <div className="p-5">
              <div className="flex items-start gap-3 p-4 rounded-v2-lg bg-v2-warning-50 border border-v2-warning-200">
                <AlertTriangle size={16} className="text-v2-warning-600 mt-0.5 shrink-0" />
                <p className="text-v2-xs text-v2-warning-700 leading-relaxed break-words">
                  {t.changeBody(gscPropertyName(current.siteUrl), gscPropertyName(chosenProperty.siteUrl))}
                </p>
              </div>
            </div>
          )}

          {load.kind === 'ready' && properties.length > 0 && !confirming && (
            <ul className="p-3 space-y-2">
              {properties.map((p) => {
                const active = chosen === p.siteUrl;
                const TypeIcon = p.type === 'domain' ? Globe : Link2;
                return (
                  <li key={p.siteUrl}>
                    <button
                      onClick={() => { setChosen(p.siteUrl); setSaveError(null); }}
                      disabled={saving || !p.usable}
                      className={`w-full flex items-center gap-3 p-3 rounded-v2-lg border text-left transition-all disabled:cursor-not-allowed ${
                        !p.usable ? 'border-v2-border opacity-60'
                          : active ? 'border-v2-primary-500 bg-v2-primary-50 ring-1 ring-v2-primary-500'
                          : 'border-v2-border hover:border-v2-primary-200 hover:bg-v2-neutral-50'
                      }`}
                      aria-pressed={active}
                    >
                      <span className="w-8 h-8 rounded-v2-lg bg-blue-50 text-blue-600 flex items-center justify-center shrink-0"><TypeIcon size={16} /></span>
                      <span className="flex-1 min-w-0">
                        <span className="flex items-center gap-2 min-w-0">
                          <span className="text-v2-sm font-medium text-v2-text-primary truncate" title={p.siteUrl}>{gscPropertyName(p.siteUrl)}</span>
                          {p.selected && <span className="shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded-v2-md bg-v2-success-50 text-v2-success-700">{t.current}</span>}
                        </span>
                        <span className="block text-[11px] text-v2-text-tertiary mt-0.5">
                          {GSC_TYPE_LABELS[lang][p.type]} · {GSC_PERMISSION_LABELS[lang][p.permissionLevel]}
                        </span>
                      </span>
                      {active && p.usable && <Check size={16} className="text-v2-primary-600 shrink-0" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {saveError && (
          <div role="alert" className="mx-4 mb-1 flex items-start gap-2 p-3 rounded-v2-lg bg-v2-error-50 border border-v2-error-200">
            <AlertCircle size={13} className="text-v2-error-500 mt-0.5 shrink-0" />
            <p className="text-v2-xs text-v2-error-600">{saveError}</p>
          </div>
        )}

        {load.kind === 'ready' && properties.length > 0 && (
          <div className="flex items-center justify-end gap-2 p-4 border-t border-v2-border">
            <button
              onClick={confirming ? () => setConfirming(false) : onClose}
              disabled={saving}
              className="px-3 py-2 rounded-v2-lg text-v2-xs font-semibold text-v2-text-secondary hover:bg-v2-neutral-50 transition-colors"
            >
              {confirming ? t.back : t.cancel}
            </button>
            <button
              onClick={() => void save()}
              disabled={!chosenProperty?.usable || unchanged || saving}
              className="flex items-center gap-1.5 px-4 py-2 rounded-v2-lg text-v2-xs font-semibold bg-v2-primary-600 text-white hover:bg-v2-primary-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {saving && <Loader2 size={13} className="animate-spin" />}
              {confirming ? t.changeConfirm : t.confirm}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
