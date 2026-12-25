// Crypto payments through NOWPayments: a hosted invoice page takes the payment, and NOWPayments
// tells us about every status change (IPN). Like the Stripe side, a notification only says *that*
// something changed: the payment is always fetched again from NOWPayments before acting on it.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Config, Plan } from '../config.ts';
import type { Sql } from '../db.ts';

export type NowPayment = {
  payment_id: number | string;
  payment_status: string;
  order_id?: string | null;
  price_amount?: number | string | null;
  price_currency?: string | null;
  pay_amount?: number | string | null;
  actually_paid?: number | string | null;
  pay_currency?: string | null;
  invoice_id?: number | string | null;
};

/** The one status NOWPayments' own SDK treats as paid: the coins arrived and were credited. */
export const PAID_STATUS = 'finished';

const TIMEOUT_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function call<T>(doFetch: typeof fetch, config: Config, path: string, init: RequestInit = {}): Promise<T> {
  const res = await doFetch(`${config.nowpayments.baseUrl}${path}`, {
    ...init,
    headers: { 'x-api-key': config.nowpayments.apiKey, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(`NOWPayments ${path} answered ${res.status}: ${String(data?.message ?? '').slice(0, 200)}`);
  return data;
}

/** POST /v1/invoice: a hosted page where the buyer picks a coin and pays. */
export async function createInvoice(
  doFetch: typeof fetch,
  config: Config,
  p: { orderId: string; plan: Plan; amount: number; successUrl: string; cancelUrl: string },
): Promise<{ id: string; url: string }> {
  const inv = await call<{ id?: number | string; invoice_url?: string }>(doFetch, config, '/v1/invoice', {
    method: 'POST',
    body: JSON.stringify({
      price_amount: p.amount,
      price_currency: 'usd',
      order_id: p.orderId,
      order_description: `Insider Trading Pro, ${p.plan === 'yearly' ? '1 year' : '1 month'}`,
      ipn_callback_url: config.nowpayments.ipnUrl,
      success_url: p.successUrl,
      cancel_url: p.cancelUrl,
    }),
  });
  if (!inv.id || !inv.invoice_url || !/^https:\/\//.test(inv.invoice_url)) throw new Error('NOWPayments returned no invoice page.');
  return { id: String(inv.id), url: inv.invoice_url };
}

/** GET /v1/payment/{id}: the payment as NOWPayments has it now. */
export const getPayment = (doFetch: typeof fetch, config: Config, paymentId: string) =>
  call<NowPayment>(doFetch, config, `/v1/payment/${encodeURIComponent(paymentId)}`);

/** Objects with their keys sorted, all the way down: the form NOWPayments signs. */
export function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, sortDeep(obj[k])]));
  }
  return value;
}

export const signIpn = (payload: unknown, secret: string) =>
  createHmac('sha512', secret.trim()).update(JSON.stringify(sortDeep(payload))).digest('hex');

/** Checks the x-nowpayments-sig header: HMAC-SHA512 of the key-sorted JSON body, keyed with the IPN secret. */
export function validIpnSignature(payload: unknown, signature: string | undefined, secret: string): boolean {
  if (!secret || !signature || !/^[0-9a-f]+$/i.test(signature.trim())) return false;
  const expected = Buffer.from(signIpn(payload, secret), 'hex');
  const actual = Buffer.from(signature.trim(), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const text = (v: unknown) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, 64));

/**
 * Records a payment's status on its order, and grants access once it is paid: one month or one year,
 * starting when the member's current crypto access ends (so paying early adds time, never loses it).
 * Safe to run any number of times for the same payment.
 */
export async function applyPayment(sql: Sql, payment: NowPayment, log: (...a: unknown[]) => void = console.warn) {
  const orderId = String(payment.order_id ?? '');
  if (!UUID.test(orderId)) {
    log(`nowpayments: payment ${payment.payment_id} has no order of ours (order_id ${orderId || 'none'}), skipped`);
    return { granted: false };
  }
  return sql.begin(async (tx) => {
    const [order] = await tx<{ id: string; user_id: string; plan: Plan; price_usd: string; period_end: Date | null }[]>`
      SELECT id, user_id, plan, price_usd, period_end FROM crypto_orders WHERE id = ${orderId} FOR UPDATE`;
    if (!order) {
      log(`nowpayments: order ${orderId} not found, skipped`);
      return { granted: false };
    }
    const status = String(payment.payment_status || 'unknown').toLowerCase().slice(0, 32);
    await tx`
      UPDATE crypto_orders SET
        status = CASE WHEN period_end IS NULL THEN ${status} ELSE status END,
        payment_id = COALESCE(${text(payment.payment_id)}, payment_id),
        pay_currency = COALESCE(${text(payment.pay_currency)}, pay_currency),
        pay_amount = COALESCE(${text(payment.pay_amount)}, pay_amount),
        actually_paid = COALESCE(${text(payment.actually_paid)}, actually_paid),
        updated_at = now()
      WHERE id = ${order.id}`;
    if (status !== PAID_STATUS || order.period_end) return { granted: false };

    // The invoice was made for this order's price in dollars: anything else is not this order.
    const price = Number(order.price_usd);
    if (String(payment.price_currency ?? '').toLowerCase() !== 'usd' || Number(payment.price_amount) + 0.005 < price) {
      log(`nowpayments: payment ${payment.payment_id} does not match order ${order.id} (${payment.price_amount} ${payment.price_currency}), not granted`);
      return { granted: false };
    }

    const interval = order.plan === 'yearly' ? '1 year' : '1 month';
    const [row] = await tx<{ end: Date }[]>`
      SELECT GREATEST(now(), COALESCE(MAX(current_period_end), now())) + ${interval}::interval AS end
      FROM subscriptions
      WHERE user_id = ${order.user_id} AND provider = 'crypto' AND status = 'active' AND current_period_end > now()`;
    const end = row!.end;
    await tx`
      INSERT INTO subscriptions (id, user_id, status, plan, price_id, current_period_end, cancel_at_period_end, provider)
      VALUES (${`crypto_${order.id}`}, ${order.user_id}, 'active', ${order.plan}, null, ${end}, true, 'crypto')
      ON CONFLICT (id) DO NOTHING`;
    const cents = Math.round(price * 100);
    await tx`
      INSERT INTO payments (id, user_id, subscription_id, status, amount_due, amount_paid, currency, number, period_end, created_at, provider)
      VALUES (${`crypto_${order.id}`}, ${order.user_id}, ${`crypto_${order.id}`}, 'paid', ${cents}, ${cents}, 'usd',
              ${`CRYPTO-${order.id.slice(0, 8).toUpperCase()}`}, ${end}, now(), 'crypto')
      ON CONFLICT (id) DO NOTHING`;
    await tx`UPDATE crypto_orders SET period_end = ${end}, paid_at = now(), updated_at = now() WHERE id = ${order.id}`;
    // The membership includes the monthly newsletter, as with a card payment.
    await tx`INSERT INTO newsletter_subscribers (email) SELECT email FROM users WHERE id = ${order.user_id} ON CONFLICT (email) DO NOTHING`;
    return { granted: true, userId: order.user_id, periodEnd: end };
  });
}
