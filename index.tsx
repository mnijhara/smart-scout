import React from 'react';
import { createRoot } from 'react-dom/client';
import LandingPageRelease from './components/LandingPageRelease';
import { parsePaymentReturn, stripPaymentParams, verifyPaymentReturn } from './utils/paymentReturn';
import './hire-ui.css';

// Route-level code splitting: the landing page is the only eager view.
// Previously every visitor downloaded the legacy app, the hiring workspace,
// Firebase Auth and the document parsers (several MB of JS, all module-
// preloaded) before the marketing page could render. The workspace (/hire)
// and legacy app (/old, candidate interview links) now load on demand.
const App = React.lazy(() => import('./App'));
const HiringLifecycleRelease = React.lazy(() => import('./components/HiringLifecycleRelease'));
const JDImportBridge = React.lazy(() => import('./components/JDImportBridge'));
const AuthGateRelease = React.lazy(() => import('./components/AuthGateRelease'));

function RouteLoading() {
  return (
    <div role="status" aria-live="polite" style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif', color: '#4b5563' }}>
      Loading Smart Scout…
    </div>
  );
}

// A lazy chunk can fail after a deploy replaces hashed assets while a tab
// holds the old shell. Offer a reload instead of a blank page.
class RouteErrorBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div role="alert" style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', gap: '1rem', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui, sans-serif', color: '#242424', padding: '1rem', textAlign: 'center' }}>
        <p>This page could not be loaded. It may have been updated since you opened it.</p>
        <button type="button" onClick={() => window.location.reload()} style={{ border: '1px solid #d1d5db', borderRadius: '0.5rem', background: '#fff', padding: '0.625rem 1rem', fontWeight: 700, cursor: 'pointer' }}>
          Reload page
        </button>
      </div>
    );
  }
}

function hasInterviewLink(): boolean {
  // Interview invitations link to https://smartscout.online/?interviewId=…
  // (see InterviewScheduler / BulkInterviewScheduler). Those candidates must
  // reach the interview in App, not the marketing landing page.
  const searchParams = new URLSearchParams(window.location.search);
  const hash = window.location.hash;
  const hashParams = new URLSearchParams(hash.includes('?') ? hash.substring(hash.indexOf('?') + 1) : '');
  const interviewId = searchParams.get('interviewId') || hashParams.get('interviewId');
  return Boolean(interviewId && interviewId.trim());
}

// Stripe Checkout returns to /?payment=success&session_id=… (or cancel).
// The redirect itself proves nothing, so this only asks the server to
// verify the session and reports the result; it never grants credits.
function PaymentReturnNotice() {
  const [notice, setNotice] = React.useState<string | null>(null);
  const handledRef = React.useRef(false);
  React.useEffect(() => {
    if (handledRef.current) return;
    handledRef.current = true;
    const paymentReturn = parsePaymentReturn(window.location.search);
    if (!paymentReturn) return;
    window.history.replaceState(
      {},
      document.title,
      `${window.location.pathname}${stripPaymentParams(window.location.search)}${window.location.hash}`,
    );
    if (paymentReturn.status === 'cancel') {
      setNotice('Checkout cancelled — no payment was taken.');
      return;
    }
    if (!paymentReturn.sessionId) return;
    let cancelled = false;
    verifyPaymentReturn((url) => fetch(url), paymentReturn.sessionId).then((verified) => {
      if (cancelled) return;
      if (verified?.paid) {
        const pack = verified.packageName ? ` for ${verified.packageName}` : '';
        const credits = verified.credits ? ` (${verified.credits} credits)` : '';
        setNotice(`Payment confirmed${pack}${credits}. Your credit balance updates once the payment is reconciled; if it does not change shortly, contact support with your checkout reference.`);
      } else {
        setNotice('We could not verify this payment automatically. If you completed checkout, your balance will update once the payment is reconciled — please do not pay again.');
      }
    });
    return () => { cancelled = true; };
  }, []);
  if (!notice) return null;
  return (
    <div role="status" style={{ position: 'fixed', left: '1rem', right: '1rem', bottom: '1rem', zIndex: 100000, maxWidth: '36rem', margin: '0 auto', background: '#111827', color: '#f9fafb', borderRadius: '0.75rem', padding: '0.875rem 1rem', fontFamily: 'system-ui, sans-serif', fontSize: '0.875rem', lineHeight: 1.5, boxShadow: '0 16px 40px rgba(0,0,0,.25)', display: 'flex', gap: '1rem', alignItems: 'flex-start' }}>
      <span style={{ flex: 1 }}>{notice}</span>
      <button type="button" aria-label="Dismiss payment notice" onClick={() => setNotice(null)} style={{ background: 'transparent', border: 0, color: 'inherit', fontWeight: 700, cursor: 'pointer', padding: 0 }}>×</button>
    </div>
  );
}

const container = document.getElementById('root');
if (container) {
  const root = createRoot(container);
  const path = window.location.pathname.replace(/\/$/, '') || '/';
  let view: React.ReactNode;
  if (path === '/old' || hasInterviewLink()) {
    view = <App />;
  } else if (path === '/hire') {
    view = (
      <AuthGateRelease>
        <>
          <JDImportBridge />
          <HiringLifecycleRelease onBack={() => window.location.assign('/')} />
        </>
      </AuthGateRelease>
    );
  } else {
    view = <LandingPageRelease onStart={() => window.location.assign('/hire')} />;
  }
  root.render(
    <React.StrictMode>
      <RouteErrorBoundary>
        <React.Suspense fallback={<RouteLoading />}>{view}</React.Suspense>
        <PaymentReturnNotice />
      </RouteErrorBoundary>
    </React.StrictMode>,
  );
}
