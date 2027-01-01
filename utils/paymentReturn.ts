/**
 * Stripe Checkout return handling.
 *
 * The success_url is an ordinary browser redirect: anyone can type
 * `/?payment=success&credits=100000`, and a crafted link with a negative
 * credits value previously reached the credit writer for a signed-in
 * user. URL parameters therefore carry no authority here — credits and
 * package names in the query string are ignored entirely. The only
 * thing a return visit may do is ask the server to verify the checkout
 * session (`/api/checkout/session-status`, which checks payment_status
 * and workspace ownership with the Stripe secret key) and display the
 * result. Granting credits stays server-side; Firestore rules forbid
 * client-side credit increases.
 */

export interface PaymentReturn {
  status: 'success' | 'cancel';
  sessionId: string | null;
}

export interface VerifiedPayment {
  paid: boolean;
  credits: number;
  packageName: string | null;
}

const SESSION_ID_PATTERN = /^cs_[A-Za-z0-9_]+$/;
const PAYMENT_PARAMS = ['payment', 'session_id', 'credits', 'package'];

export function parsePaymentReturn(search: string): PaymentReturn | null {
  const params = new URLSearchParams(search);
  const status = params.get('payment');
  if (status !== 'success' && status !== 'cancel') return null;
  const sessionId = params.get('session_id')?.trim() || null;
  return {
    status,
    sessionId: sessionId && SESSION_ID_PATTERN.test(sessionId) ? sessionId : null,
  };
}

/** Remove payment-return params, preserving unrelated ones (interview links). */
export function stripPaymentParams(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of PAYMENT_PARAMS) params.delete(key);
  const rest = params.toString();
  return rest ? `?${rest}` : '';
}

type FetchLike = (url: string) => Promise<{ ok: boolean; json: () => Promise<any> }>;

/**
 * Display-only verification. Returns null when verification could not be
 * performed; an unpaid session reports no credits/package even if the
 * response body claims otherwise.
 */
export async function verifyPaymentReturn(
  fetchFn: FetchLike,
  sessionId: string | null,
): Promise<VerifiedPayment | null> {
  if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) return null;
  try {
    const response = await fetchFn(`/api/checkout/session-status?session_id=${encodeURIComponent(sessionId)}`);
    if (!response.ok) return null;
    const data = await response.json();
    if (data?.paid !== true) return { paid: false, credits: 0, packageName: null };
    const credits = Number(data.credits);
    return {
      paid: true,
      credits: Number.isFinite(credits) && credits > 0 ? credits : 0,
      packageName: typeof data.packageName === 'string' && data.packageName ? data.packageName : null,
    };
  } catch {
    return null;
  }
}
