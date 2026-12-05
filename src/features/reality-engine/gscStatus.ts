import type { ConnectedSource } from './types';

type Lang = 'es' | 'en';

// Mirrors the server: an authorisation attempt is only valid for 15 minutes.
export const GSC_ATTEMPT_TTL_MS = 15 * 60 * 1000;

export const GSC_AUTHORIZED_MESSAGE: Record<Lang, string> = {
  es: 'Autorización completada; pendiente de seleccionar propiedad.',
  en: 'Authorisation complete; a property still needs to be selected.',
};

export function isGSCAuthorized(source: ConnectedSource): boolean {
  return source.status === 'connecting' && source.metadata?.phase === 'select_property';
}

export function isStaleGSCAttempt(source: ConnectedSource, now = Date.now()): boolean {
  if (source.status !== 'connecting' || source.metadata?.phase !== 'authorizing') return false;
  const started = typeof source.metadata.oauth_started_at === 'string' ? Date.parse(source.metadata.oauth_started_at) : NaN;
  return !Number.isFinite(started) || now - started > GSC_ATTEMPT_TTL_MS;
}

const GSC_ERROR_MESSAGES: Record<string, Record<Lang, string>> = {
  GOOGLE_CONSENT_DENIED: {
    es: 'Cancelaste la autorización en Google. Puedes volver a intentarlo cuando quieras.',
    en: 'You cancelled the authorisation on Google. You can try again whenever you like.',
  },
  GSC_SCOPE_NOT_GRANTED: {
    es: 'No se concedió el permiso para leer Search Console. Vuelve a intentarlo y marca la casilla de Search Console.',
    en: 'Permission to read Search Console was not granted. Try again and tick the Search Console box.',
  },
  MISSING_REFRESH_TOKEN: {
    es: 'Google no concedió acceso permanente. Retira el acceso de LocalSEOHub en tu cuenta de Google y vuelve a intentarlo.',
    en: 'Google did not grant lasting access. Remove LocalSEOHub from your Google account access and try again.',
  },
  ATTEMPT_EXPIRED: {
    es: 'El intento de conexión caducó (15 minutos). Vuelve a empezar.',
    en: 'The connection attempt expired (15 minutes). Please start again.',
  },
  OAUTH_EXPIRED: {
    es: 'El intento de conexión caducó (15 minutos). Vuelve a empezar.',
    en: 'The connection attempt expired (15 minutes). Please start again.',
  },
  ATTEMPT_NOT_FOUND: {
    es: 'Este enlace de autorización ya no es válido o ya se usó. Vuelve a empezar desde Fuentes.',
    en: 'This authorisation link is no longer valid or was already used. Start again from Sources.',
  },
  OAUTH_CODE_INVALID: {
    es: 'Google rechazó la autorización. Vuelve a empezar.',
    en: 'Google rejected the authorisation. Please start again.',
  },
  BUSINESS_NOT_FOUND: {
    es: 'El negocio de este intento ya no pertenece a tu cuenta.',
    en: 'The business for this attempt no longer belongs to your account.',
  },
  NOT_CONFIGURED: {
    es: 'La conexión con Google Search Console todavía no está disponible.',
    en: 'The Google Search Console connection is not available yet.',
  },
  BINDING_MISMATCH: {
    es: 'Esta autorización se inició en otro navegador, pestaña o cuenta. Por seguridad no se ha aplicado. Vuelve a empezar desde Fuentes en este navegador.',
    en: 'This authorisation was started in another browser, tab or account. For your security it was not applied. Start again from Sources in this browser.',
  },
  NOT_AUTHENTICATED: {
    es: 'Tu sesión ha caducado. Inicia sesión y vuelve a conectar Search Console desde Fuentes.',
    en: 'Your session has expired. Sign in and connect Search Console again from Sources.',
  },
  DISCONNECT_FAILED: {
    es: 'No pudimos desconectar Search Console. La conexión sigue activa; vuelve a intentarlo.',
    en: 'We could not disconnect Search Console. The connection is still active; please try again.',
  },
  DISCONNECT_INCOMPLETE: {
    es: 'No pudimos confirmar que la desconexión de Search Console se completara. Vuelve a intentarlo.',
    en: 'We could not confirm that Search Console was fully disconnected. Please try again.',
  },
  MISSING_STATE: {
    es: 'No recibimos la respuesta de Google. Vuelve a empezar desde Fuentes.',
    en: 'We did not receive Google\'s response. Start again from Sources.',
  },
  BUSINESS_SELECTION_REQUIRED: {
    es: 'Tienes varios negocios. Elige primero el negocio que quieres conectar.',
    en: 'You have several businesses. Choose the business to connect first.',
  },
  FORBIDDEN: {
    es: 'Este negocio no pertenece a tu cuenta.',
    en: 'This business does not belong to your account.',
  },
  NO_BUSINESS: {
    es: 'Primero crea tu negocio en Mi negocio.',
    en: 'Create your business in My business first.',
  },
  NOT_READY: {
    es: 'Search Console aún no está autorizado para este negocio. Vuelve a conectarlo desde Fuentes.',
    en: 'Search Console is not authorised for this business yet. Connect it again from Sources.',
  },
  GSC_REAUTH_REQUIRED: {
    es: 'Google ha retirado el acceso a Search Console. Vuelve a conectar la cuenta.',
    en: 'Google has revoked access to Search Console. Connect the account again.',
  },
  GOOGLE_PERMISSION_DENIED: {
    es: 'Google no permite a esta cuenta consultar Search Console o esta propiedad. Revisa los permisos en Search Console.',
    en: 'Google does not allow this account to read Search Console or this property. Check the permissions in Search Console.',
  },
  GOOGLE_RATE_LIMITED: {
    es: 'Google ha recibido demasiadas consultas. Espera un momento y vuelve a intentarlo.',
    en: 'Google received too many requests. Wait a moment and try again.',
  },
  GOOGLE_UNAVAILABLE: {
    es: 'Google Search Console no responde ahora mismo. Inténtalo de nuevo en unos minutos.',
    en: 'Google Search Console is not responding right now. Try again in a few minutes.',
  },
  CONCURRENT_UPDATE: {
    es: 'Se estaba actualizando la conexión al mismo tiempo. Vuelve a intentarlo.',
    en: 'The connection was being updated at the same time. Please try again.',
  },
  INVALID_PROPERTY: {
    es: 'La propiedad elegida no es válida. Vuelve a cargar la lista.',
    en: 'The chosen property is not valid. Reload the list.',
  },
  PROPERTY_NOT_ACCESSIBLE: {
    es: 'Esa propiedad ya no está disponible para tu cuenta de Google. Vuelve a cargar la lista.',
    en: 'That property is no longer available to your Google account. Reload the list.',
  },
  PROPERTY_NOT_ELIGIBLE: {
    es: 'Tu cuenta no tiene acceso verificado a esa propiedad. Elige otra o verifícala en Search Console.',
    en: 'Your account has no verified access to that property. Pick another one or verify it in Search Console.',
  },
  PROPERTY_REQUIRED: {
    es: 'Selecciona primero una propiedad de Search Console.',
    en: 'Select a Search Console property first.',
  },
  SYNC_IN_PROGRESS: {
    es: 'Ya hay una sincronización en curso. Espera a que termine.',
    en: 'A sync is already running. Wait for it to finish.',
  },
  PROPERTY_CHANGED: {
    es: 'La propiedad cambió durante la sincronización. No se guardó nada de la anterior; sincroniza de nuevo.',
    en: 'The property changed during the sync. Nothing from the previous one was saved; sync again.',
  },
  SYNC_SUPERSEDED: {
    es: 'Esta sincronización fue sustituida por otra más reciente. No se guardó nada de ella.',
    en: 'This sync was replaced by a newer one. Nothing from it was saved.',
  },
  INVALID_GOOGLE_RESPONSE: {
    es: 'Google devolvió datos que no pudimos comprobar. No se ha guardado nada; inténtalo más tarde.',
    en: 'Google returned data we could not check. Nothing was saved; try again later.',
  },
  SYNC_FAILED: {
    es: 'No se pudo completar la sincronización. Inténtalo de nuevo.',
    en: 'The sync could not be completed. Please try again.',
  },
  PROPERTY_ACCESS_LOST: {
    es: 'Has perdido el acceso a la propiedad vinculada. Selecciona otra propiedad.',
    en: 'Access to the linked property was lost. Select another property.',
  },
};

export const GSC_PERMISSION_LABELS: Record<Lang, Record<string, string>> = {
  es: { siteOwner: 'Propietario', siteFullUser: 'Acceso completo', siteRestrictedUser: 'Acceso restringido', siteUnverifiedUser: 'Sin verificar' },
  en: { siteOwner: 'Owner', siteFullUser: 'Full access', siteRestrictedUser: 'Restricted access', siteUnverifiedUser: 'Unverified' },
};

export const GSC_TYPE_LABELS: Record<Lang, Record<'domain' | 'url_prefix', string>> = {
  es: { domain: 'Dominio', url_prefix: 'Prefijo de URL' },
  en: { domain: 'Domain', url_prefix: 'URL prefix' },
};

export function gscPropertyName(siteUrl: string): string {
  return siteUrl.startsWith('sc-domain:') ? siteUrl.slice('sc-domain:'.length) : siteUrl;
}

export function isGSCAwaitingFirstSync(source: ConnectedSource): boolean {
  return source.status === 'connected' && !source.verified_at && !!source.external_account_id;
}

export type GSCSyncRun = {
  status: 'running' | 'succeeded' | 'no_data' | 'failed';
  errorCode: string | null;
  startedAt: string;
  dailyRows: number;
};

// The server closes a run left open for 15 minutes; never show it as in progress beyond that.
export function isGSCSyncRunning(run: GSCSyncRun | null, now = Date.now()): boolean {
  return run?.status === 'running' && now - Date.parse(run.startedAt) < GSC_ATTEMPT_TTL_MS;
}

export const GSC_SYNC_COPY: Record<Lang, { syncNow: string; syncing: string; noData: string; synced: (days: number) => string }> = {
  es: {
    syncNow: 'Sincronizar ahora',
    syncing: 'Sincronizando con Google…',
    noData: 'Google todavía no tiene estadísticas de esta propiedad para los últimos 28 días. Es normal en propiedades recién verificadas; vuelve a sincronizar en unos días.',
    synced: (days) => `Últimos 28 días guardados: ${days} ${days === 1 ? 'día' : 'días'} con actividad en Google.`,
  },
  en: {
    syncNow: 'Sync now',
    syncing: 'Syncing with Google…',
    noData: 'Google has no statistics for this property for the last 28 days yet. This is normal for recently verified properties; sync again in a few days.',
    synced: (days) => `Last 28 days saved: ${days} ${days === 1 ? 'day' : 'days'} with Google activity.`,
  },
};

const GENERIC_ERROR: Record<Lang, string> = {
  es: 'No se pudo completar la autorización con Google Search Console. Inténtalo de nuevo.',
  en: 'We could not complete the Google Search Console authorisation. Please try again.',
};

export function gscErrorMessage(code: string | null | undefined, lang: Lang = 'es'): string {
  if (code && GSC_ERROR_MESSAGES[code]) return GSC_ERROR_MESSAGES[code][lang];
  return GENERIC_ERROR[lang];
}
