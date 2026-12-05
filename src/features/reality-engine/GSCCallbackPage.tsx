import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertCircle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import { completeGSCConnection, startGSCConnection } from './engine';
import { takeGSCOAuthReturn } from './gscOAuthReturn';
import { GSC_AUTHORIZED_MESSAGE, gscErrorMessage } from './gscStatus';
import { useBusiness } from '../business-memory/BusinessContext';

type Outcome = { kind: 'pending' } | { kind: 'authorized' } | { kind: 'error'; code: string };

// The Google response is handed to the server together with this tab's binding key; tokens never reach the browser.
export default function GSCCallbackPage() {
  const navigate = useNavigate();
  const { businessId } = useBusiness();
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'pending' });
  const [retrying, setRetrying] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = takeGSCOAuthReturn();
    if (!params) {
      setOutcome({ kind: 'error', code: 'MISSING_STATE' });
      return;
    }
    void completeGSCConnection(params).then((result) => {
      setOutcome(result.status === 'authorized' ? { kind: 'authorized' } : { kind: 'error', code: result.code });
    });
  }, []);

  const handleRetry = async () => {
    if (!businessId) {
      navigate('/fuentes');
      return;
    }
    setRetrying(true);
    const result = await startGSCConnection(businessId);
    if (result.status === 'redirect') {
      window.location.href = result.url;
      return;
    }
    setRetrying(false);
    setOutcome({ kind: 'error', code: result.code });
  };

  return (
    <div className="min-h-screen bg-v2-bg-primary font-v2 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-v2-2xl border border-v2-border shadow-v2-lg p-6 sm:p-8">
        {outcome.kind === 'pending' && (
          <div className="text-center py-10" aria-live="polite">
            <Loader2 className="w-8 h-8 animate-spin text-v2-text-tertiary mx-auto mb-4" />
            <p className="text-v2-sm font-semibold text-v2-text-primary">Completando la autorización…</p>
          </div>
        )}
        {outcome.kind === 'authorized' && (
          <div className="text-center py-6" aria-live="polite">
            <div className="w-14 h-14 rounded-full bg-v2-success-50 flex items-center justify-center mx-auto mb-4">
              <CheckCircle2 className="w-7 h-7 text-v2-success-600" />
            </div>
            <h2 className="text-v2-lg font-bold text-v2-text-primary mb-2">Google Search Console autorizado</h2>
            <p className="text-v2-xs text-v2-text-secondary mb-6 max-w-sm mx-auto">{GSC_AUTHORIZED_MESSAGE.es}</p>
            <button onClick={() => navigate('/fuentes')} className="v2-btn-primary px-6 py-2.5 text-v2-sm font-semibold">
              Volver a Fuentes
            </button>
          </div>
        )}
        {outcome.kind === 'error' && (
          <div className="text-center py-6" role="alert">
            <div className="w-14 h-14 rounded-full bg-v2-error-50 flex items-center justify-center mx-auto mb-4">
              <AlertCircle className="w-7 h-7 text-v2-error-500" />
            </div>
            <h2 className="text-v2-lg font-bold text-v2-text-primary mb-2">No se pudo autorizar Search Console</h2>
            <p className="text-v2-xs text-v2-text-secondary mb-6 max-w-sm mx-auto">{gscErrorMessage(outcome.code)}</p>
            <div className="flex flex-col-reverse sm:flex-row items-center justify-center gap-3">
              <button
                onClick={() => navigate('/fuentes')}
                className="w-full sm:w-auto px-5 py-2.5 rounded-v2-lg text-v2-sm font-semibold border border-v2-border text-v2-text-secondary hover:bg-v2-neutral-50 transition-colors"
              >
                Volver a Fuentes
              </button>
              <button
                onClick={handleRetry}
                disabled={retrying}
                className="w-full sm:w-auto v2-btn-primary px-5 py-2.5 text-v2-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-60"
              >
                {retrying ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
                Reintentar conexión
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
