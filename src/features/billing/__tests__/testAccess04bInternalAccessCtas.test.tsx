// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseBillingStatus, type BillingStatus } from '../model';

const env = vi.hoisted(() => ({ status: null as BillingStatus | null, run: vi.fn() }));

vi.mock('../../../lib/supabase', () => ({ supabase: {} }));
vi.mock('../BillingContext', () => ({ useBilling: () => ({ status: env.status, error: null, loading: false, refresh: vi.fn(async () => {}) }) }));
vi.mock('../useBillingAction', () => ({ useBillingAction: () => ({ run: env.run, pending: null, errorCode: null, clearError: () => {} }) }));
vi.mock('../analytics', () => ({ trackPaywallViewed: vi.fn() }));
vi.mock('../repository', () => ({ runBillingAction: vi.fn(async () => ({})) }));
vi.mock('../purchase', () => ({ trackPurchaseAfterCheckout: vi.fn() }));
vi.mock('../../../lib/i18n', () => ({ useI18n: () => ({ lang: 'es', t: (k: string) => k }) }));
vi.mock('../../../hooks/useAuth', () => ({ useAuth: () => ({ session: null }) }));

import { PlanCard, TrialBanner } from '../BillingNotices';
import BillingPage from '../BillingPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const raw = (state: string, has_premium: unknown, internal_test_entitlement: unknown = false) =>
  parseBillingStatus({ state, has_premium, internal_test_entitlement, trial_ends_at: '2026-11-20T00:00:00Z', current_period_end: '2026-12-20T00:00:00Z' });

const SCENARIOS = {
  expiredNoAccess: () => raw('TRIAL_EXPIRED', false, false),
  expiredInternal: () => raw('TRIAL_EXPIRED', true, true),
  canceledInternal: () => raw('SUBSCRIPTION_CANCELED', true, true),
  subscriptionActive: () => raw('SUBSCRIPTION_ACTIVE', true, false),
  internalRevoked: () => raw('TRIAL_EXPIRED', false, false),
  tamperedClient: () => raw('TRIAL_EXPIRED', false, true),
  tamperedStrings: () => raw('TRIAL_EXPIRED', 'true', 'true'),
};

let root: Root;
let host: HTMLDivElement;
function render(node: React.ReactNode) {
  act(() => root.render(<MemoryRouter>{node}</MemoryRouter>));
  return host.textContent ?? '';
}
const subscribeButtons = () => [...host.querySelectorAll('button')].filter((b) => b.textContent?.includes('Activar suscripción'));

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  env.run.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('TEST-ACCESS-04B billing CTAs with internal access', () => {
  it('T1. expired trial without internal access keeps the banner and the checkout', () => {
    env.status = SCENARIOS.expiredNoAccess();
    expect(render(<TrialBanner />)).toContain('Tu prueba gratuita ha finalizado');
    expect(subscribeButtons()).toHaveLength(1);
    subscribeButtons()[0].click();
    expect(env.run).toHaveBeenCalledWith('checkout');

    render(<PlanCard />);
    expect(subscribeButtons()).toHaveLength(1);

    const page = render(<BillingPage />);
    expect(page).toContain('Tu prueba gratuita ha terminado');
    expect(subscribeButtons()).toHaveLength(1);
  });

  it('T2. expired trial with active internal access shows no blocking notice nor checkout', () => {
    env.status = SCENARIOS.expiredInternal();
    expect(env.status.hasPremium).toBe(true);
    expect(render(<TrialBanner />)).toBe('');

    const card = render(<PlanCard />);
    expect(subscribeButtons()).toHaveLength(0);
    expect(card).toContain('Ver facturación');

    const page = render(<BillingPage />);
    expect(subscribeButtons()).toHaveLength(0);
    expect(page).not.toContain('Tu prueba gratuita ha terminado');
    expect(page).toContain('Tienes un acceso temporal concedido por LocalSEOHub');
    expect(page).toContain('No es una suscripción de pago');
    expect(page).toContain('Prueba finalizada');
    expect(page).not.toMatch(/Gestionar suscripción|Cancelar suscripción|Próximo cobro/);
    expect(env.run).not.toHaveBeenCalled();
  });

  it('T2b. a canceled subscription with internal access is treated the same way', () => {
    env.status = SCENARIOS.canceledInternal();
    expect(render(<TrialBanner />)).toBe('');
    render(<PlanCard />);
    expect(subscribeButtons()).toHaveLength(0);
    expect(render(<BillingPage />)).toContain('Cancelada');
    expect(subscribeButtons()).toHaveLength(0);
  });

  it('T3. a real active subscription keeps its current behaviour', () => {
    env.status = SCENARIOS.subscriptionActive();
    expect(render(<TrialBanner />)).toBe('');
    expect(render(<PlanCard />)).toBe('');
    const page = render(<BillingPage />);
    expect(subscribeButtons()).toHaveLength(0);
    expect(page).toContain('Gestionar suscripción');
    expect(page).toContain('Cancelar suscripción');
    expect(page).not.toContain('acceso temporal');
  });

  it('T4. revoked or expired internal access restores the restrictions and the checkout', () => {
    env.status = SCENARIOS.internalRevoked();
    expect(env.status.hasPremium).toBe(false);
    expect(render(<TrialBanner />)).toContain('Tu prueba gratuita ha finalizado');
    expect(subscribeButtons()).toHaveLength(1);
    expect(render(<BillingPage />)).not.toContain('acceso temporal');
    expect(subscribeButtons()).toHaveLength(1);
  });

  it('T5. a client-side flag without server has_premium never hides the paywall or grants access', () => {
    for (const make of [SCENARIOS.tamperedClient, SCENARIOS.tamperedStrings]) {
      env.status = make();
      expect(env.status.hasPremium).toBe(false);
      expect(render(<TrialBanner />)).toContain('Tu prueba gratuita ha finalizado');
      expect(subscribeButtons()).toHaveLength(1);
    }
  });

  it('T6. trial users can still subscribe early from the plan card and billing page', () => {
    env.status = parseBillingStatus({ state: 'TRIAL_ACTIVE', has_premium: true, trial_ends_at: '2099-01-01T00:00:00Z' });
    render(<PlanCard />);
    expect(subscribeButtons()).toHaveLength(1);
    render(<BillingPage />);
    expect(subscribeButtons()).toHaveLength(1);
  });
});
