import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createBillingHandler, type BillingDeps } from '../../../../supabase/functions/stripe-billing/handler.ts';
import { onlyPlanSubscriptions, planPriceIdsFromEnv, validatePrice, type StripePriceLike, type StripeSubscriptionLike } from '../../../../supabase/functions/stripe-billing/logic.ts';

// FIXTURE / MOCK data only. No Stripe API call is made and no payment is attempted.

const ROOT = resolve(__dirname, '../../../../');
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const sha = (p: string) => createHash('sha256').update(readFileSync(join(ROOT, p))).digest('hex');
const billingIndex = src('supabase/functions/stripe-billing/index.ts');
const NOW = new Date('2026-05-01T12:00:00Z');

function deps(over: Partial<BillingDeps> = {}) {
  return {
    siteUrl: 'https://app.localseohub.com',
    planPriceIds: new Set(['price_ok']) as ReadonlySet<string>,
    getUser: vi.fn(async () => ({ id: 'user-a', email: 'a@x.test' })),
    findCustomer: vi.fn(async () => null as string | null),
    createCustomer: vi.fn(async () => 'cus_new'),
    listSubscriptions: vi.fn(async () => [] as StripeSubscriptionLike[]),
    resolvePrice: vi.fn(async () => ({ ok: true as const, priceId: 'price_ok' })),
    findOpenCheckout: vi.fn(async () => null as string | null),
    trialEndsAt: vi.fn(async () => null as number | null),
    createCheckout: vi.fn(async () => 'https://checkout.stripe.com/c/pay/cs_1'),
    createPortal: vi.fn(async () => 'https://billing.stripe.com/p/session/1'),
    setCancelAtPeriodEnd: vi.fn(async () => {}),
    applySnapshot: vi.fn(async () => ({ applied: true, previous_status: null, previous_cancel_at_period_end: false })),
    track: vi.fn(async () => {}),
    now: () => NOW,
    log: vi.fn(),
    ...over,
  };
}

const checkout = () => new Request('https://x/stripe-billing', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-a' },
  body: JSON.stringify({ action: 'checkout' }),
});

const PRICE: StripePriceLike = { id: 'price_ok', active: true, currency: 'eur', unit_amount: 999, livemode: true, type: 'recurring', recurring: { interval: 'month', interval_count: 1 } };

async function expectRefused(d: ReturnType<typeof deps>) {
  const res = await createBillingHandler(d)(checkout());
  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({ error: 'billing_unavailable' });
  expect(d.createCustomer).not.toHaveBeenCalled();
  expect(d.createCheckout).not.toHaveBeenCalled();
  expect(d.track).not.toHaveBeenCalled();
}

describe('F3-02-FIX01 · D1 mandatory price', () => {
  it('1. no configured price: checkout refused with a controlled error', async () => {
    await expectRefused(deps({
      planPriceIds: planPriceIdsFromEnv(undefined),
      resolvePrice: vi.fn(async () => ({ ok: false as const, reason: 'price_not_configured' })),
    }));
  });

  it('2. empty plan set refuses checkout even if a price resolves', async () => {
    await expectRefused(deps({ planPriceIds: planPriceIdsFromEnv('  ') }));
  });

  it('3. correct configured price: checkout allowed at that exact price', async () => {
    const d = deps();
    const res = await createBillingHandler(d)(checkout());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_1' });
    expect(vi.mocked(d.createCheckout).mock.calls[0][0].priceId).toBe('price_ok');
  });

  it('4. a resolved price outside the plan set is refused (no alternative-price subscription)', async () => {
    await expectRefused(deps({ resolvePrice: vi.fn(async () => ({ ok: true as const, priceId: 'price_other' })) }));
  });

  it.each([
    ['inactive', { active: false }],
    ['wrong amount', { unit_amount: 499 }],
    ['wrong currency', { currency: 'usd' }],
    ['yearly', { recurring: { interval: 'year', interval_count: 1 } }],
    ['one-time', { type: 'one_time', recurring: null }],
    ['other environment', { livemode: false }],
  ])('5. wrong price (%s) is rejected and checkout is refused', async (_n, over) => {
    const check = validatePrice({ ...PRICE, ...over } as StripePriceLike, true);
    expect(check.ok).toBe(false);
    await expectRefused(deps({ resolvePrice: vi.fn(async () => ({ ok: false as const, reason: 'invalid' })) }));
  });

  it('6. configured price not found for this Stripe key is refused', async () => {
    await expectRefused(deps({ resolvePrice: vi.fn(async () => ({ ok: false as const, reason: 'configured_price_not_found_for_this_stripe_key' })) }));
  });

  it('7. the server no longer searches Stripe for an alternative price', () => {
    expect(billingIndex).not.toMatch(/lookup_keys|PRICE_LOOKUP_KEY|prices\.list/);
    expect(billingIndex).toContain("reason: 'price_not_configured'");
    expect(billingIndex).toContain('validatePrice(price, expectLive)');
  });

  it('8. checkout and Premium recognition share the same price set', () => {
    expect(billingIndex).toContain("const planPriceIds = planPriceIdsFromEnv(Deno.env.get('STRIPE_PRICE_ID'));");
    expect(src('supabase/functions/stripe-webhook/index.ts')).toContain("planPriceIdsFromEnv(Deno.env.get('STRIPE_PRICE_ID'))");
    const other = { id: 'sub_x', status: 'active', items: { data: [{ price: { id: 'price_other' } }] } } as StripeSubscriptionLike;
    expect(onlyPlanSubscriptions([other], new Set(['price_ok']))).toEqual([]);
  });
});

describe('F3-02-FIX01 · D2 retired functions', () => {
  it.each(['stripe-checkout', 'stripe-cancel-subscription'])('9. %s only answers 410 and cannot touch Stripe', async (fn) => {
    const code = src(`supabase/functions/${fn}/index.ts`);
    expect(code).toContain('status: 410');
    expect(code).not.toMatch(/import|stripe\.|fetch\(|subscriptions|checkout\.sessions|Deno\.env/);
    expect(sha(`supabase/functions/${fn}/index.ts`)).toBe('1be25a3099993db0c6fb8561add3f5e4b53ce841bd3c8b168ce96da745361d96');
  });

  it('10. no app code calls the retired functions', () => {
    const app = ['src/features/billing/repository.ts', 'src/features/billing/BillingPage.tsx'].map(src).join('\n');
    expect(app).not.toMatch(/stripe-checkout|stripe-cancel-subscription/);
    expect(app).toContain('stripe-billing');
  });
});

describe('F3-02-FIX01 · untouched scope', () => {
  it.each([
    ['supabase/functions/stripe-webhook/handler.ts', '942cfbf83aef8524d35d692c49210f357cf86ac5b171bf177c1dbfc5ccdbd1ee'],
    ['supabase/functions/stripe-webhook/logic.ts', 'fbf86fce0e91b8cbee1591f070de1cd2eb8590f0376b42a8bf78e3b362a4c508'],
    ['supabase/functions/stripe-webhook/index.ts', '484c39f7e3fa4b5a60a32bb0af1a40d37d5a8ac6ad86d396376c5b1ed74f2ffb'],
    ['supabase/functions/stripe-billing/logic.ts', '5c4aacd4b7434e69d50fdffdc55bd942b3bf510a1ef4b07ae6d035e2541b227d'],
  ])('11. %s is unchanged', (p, hash) => expect(sha(p)).toBe(hash));
});
