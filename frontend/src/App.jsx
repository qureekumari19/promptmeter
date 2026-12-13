import React, { useEffect, useState, useCallback } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  Zap,
  CreditCard,
  Activity,
  Play,
  RotateCcw,
  CheckCircle2,
  AlertOctagon,
  ChevronDown,
  ChevronRight,
  Coins
} from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';

const CURRENCY_SYMBOLS = {
  usd: '$',
  eur: '€',
  inr: '₹'
};

function formatMoney(cents, currency = 'usd') {
  const sym = CURRENCY_SYMBOLS[currency?.toLowerCase()] || '$';
  return `${sym}${(Number(cents || 0) / 100).toFixed(2)}`;
}

export default function App() {
  const [walletData, setWalletData] = useState(null);
  const [events, setEvents] = useState([]);
  const [expandedEventId, setExpandedEventId] = useState(null);
  const [sseConnected, setSseConnected] = useState(false);

  const [goal, setGoal] = useState(
    'Analyze global SaaS AI pricing models across US, EU, and India'
  );
  const [isRunning, setIsRunning] = useState(false);
  const [isFunding, setIsFunding] = useState(false);
  const [liveTrace, setLiveTrace] = useState([]);
  const [runStatus, setRunStatus] = useState(null);
  const [haltedReason, setHaltedReason] = useState(null);
  const [banner, setBanner] = useState(null);

  const fetchWallet = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/wallet`);
      const data = await res.json();
      setWalletData(data);
      if (Array.isArray(data.recentEvents)) {
        setEvents(data.recentEvents);
      }
    } catch (err) {
      console.error('Failed to load wallet:', err);
    }
  }, []);

  useEffect(() => {
    fetchWallet();

    const params = new URLSearchParams(window.location.search);
    if (params.get('checkout') === 'success') {
      setBanner({
        type: 'success',
        text: 'Stripe Checkout completed! Waiting for webhook to credit wallet & vault card...'
      });
      setTimeout(fetchWallet, 1500);
      window.history.replaceState({}, '', window.location.pathname);
    } else if (params.get('checkout') === 'cancelled') {
      setBanner({ type: 'warn', text: 'Stripe Checkout was cancelled.' });
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [fetchWallet]);

  // Real-time Server-Sent Events (SSE) listener for live Stripe & Agent events
  useEffect(() => {
    const evtSource = new EventSource(`${API_BASE}/api/events/stream`);

    evtSource.onopen = () => setSseConnected(true);
    evtSource.onerror = () => setSseConnected(false);

    evtSource.onmessage = (e) => {
      try {
        const eventEntry = JSON.parse(e.data);
        setEvents((prev) => [eventEntry, ...prev].slice(0, 60));

        // Keep wallet state synchronized in real time
        if (eventEntry.payload?.user) {
          setWalletData((prev) => (prev ? { ...prev, user: eventEntry.payload.user } : prev));
        }

        // Stream individual agent steps live into the trace panel
        if (eventEntry.type === 'agent.step_completed' && eventEntry.payload?.step) {
          setLiveTrace((prev) => [...prev, eventEntry.payload.step]);
        }

        if (eventEntry.type === 'auto_top_up.executed') {
          setLiveTrace((prev) => [
            ...prev,
            {
              event: 'AUTO_TOP_UP_TRIGGERED',
              paymentIntentId: eventEntry.payload?.paymentIntent?.id,
              reloadedCents: eventEntry.payload?.paymentIntent?.amount,
              newBalanceCents: eventEntry.payload?.user?.balanceCents,
              idempotencyKey: eventEntry.payload?.idempotencyKey
            }
          ]);
        }

        if (eventEntry.type === 'checkout.session.completed') {
          setBanner({
            type: 'success',
            text: eventEntry.summary
          });
          fetchWallet();
        }
      } catch (err) {
        console.error('SSE parse error:', err);
      }
    };

    return () => evtSource.close();
  }, [fetchWallet]);

  const user = walletData?.user;
  const currency = user?.currency || 'usd';

  async function handleCheckout(amountCents) {
    setIsFunding(true);
    try {
      const res = await fetch(`${API_BASE}/api/checkout/create-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountCents, currency })
      });
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      } else {
        setBanner({ type: 'error', text: data.error || 'Could not start Stripe Checkout' });
      }
    } catch (err) {
      setBanner({ type: 'error', text: err.message });
    } finally {
      setIsFunding(false);
    }
  }

  async function updateSettings(patch) {
    try {
      const res = await fetch(`${API_BASE}/api/wallet/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (data.user) {
        setWalletData((prev) => (prev ? { ...prev, user: data.user } : prev));
      }
    } catch (err) {
      console.error('Settings update failed:', err);
    }
  }

  async function handleRunAgent() {
    setIsRunning(true);
    setLiveTrace([]);
    setRunStatus('RUNNING');
    setHaltedReason(null);
    setBanner(null);

    try {
      const res = await fetch(`${API_BASE}/api/agent/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goal })
      });
      const data = await res.json();
      if (data.error) {
        setRunStatus('ERROR');
        setHaltedReason(data.error);
      } else {
        setRunStatus(data.status);
        setHaltedReason(data.haltedReason);
        if (data.wallet) {
          setWalletData((prev) => (prev ? { ...prev, user: data.wallet } : prev));
        }
      }
    } catch (err) {
      setRunStatus('ERROR');
      setHaltedReason(err.message);
    } finally {
      setIsRunning(false);
    }
  }

  function eventBadgeColor(type) {
    if (type.includes('halted') || type.includes('failed')) {
      return 'bg-rose-500/20 text-rose-300 border-rose-500/40';
    }
    if (type.includes('auto_top_up') || type.includes('payment_intent.succeeded')) {
      return 'bg-amber-500/20 text-amber-300 border-amber-500/40';
    }
    if (type.includes('meter_event')) {
      return 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40';
    }
    if (type.includes('checkout')) {
      return 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
    }
    return 'bg-slate-700/60 text-slate-300 border-slate-600';
  }

  const balancePercent = user ? Math.min(100, Math.round((user.balanceCents / 500) * 100)) : 0;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Top Bar */}
      <header className="border-b border-slate-800 bg-slate-900/70 backdrop-blur sticky top-0 z-20">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-lg bg-indigo-600 flex items-center justify-center shadow-lg shadow-indigo-600/30">
              <ShieldCheck className="w-5 h-5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight flex items-center gap-2">
                PromptMeter
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                  Stripe Usage Guardrail
                </span>
              </h1>
              <p className="text-xs text-slate-400">
                Real-time LLM token circuit-breaker &amp; Stripe Billing Meter proxy
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-2.5 py-1 rounded-md bg-slate-800 border border-slate-700 font-mono text-slate-300">
              Meter: {walletData?.meterId || 'initializing...'}
            </span>
            <span className="px-2.5 py-1 rounded-md bg-slate-800 border border-slate-700 font-mono text-slate-300">
              Customer: {user?.stripeCustomerId || '...'}
            </span>
            <span
              className={`px-2.5 py-1 rounded-md border flex items-center gap-1.5 font-medium ${
                sseConnected
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  sseConnected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'
                }`}
              />
              {sseConnected ? 'LIVE RAILS' : 'OFFLINE'}
            </span>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto px-4 py-6">
        {banner && (
          <div
            className={`mb-5 px-4 py-3 rounded-lg border text-sm flex items-center justify-between ${
              banner.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : banner.type === 'error'
                ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
            }`}
          >
            <span>{banner.text}</span>
            <button onClick={() => setBanner(null)} className="text-xs underline opacity-80">
              Dismiss
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* LEFT 7 COLS: Wallet, Guardrails & Agent Runner */}
          <div className="lg:col-span-7 space-y-6">
            {/* Wallet & Guardrail Row */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Prepaid Wallet Card */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                      <Coins className="w-4 h-4 text-indigo-400" />
                      Prepaid Compute Wallet
                    </span>
                    <select
                      value={currency}
                      onChange={(e) => updateSettings({ currency: e.target.value })}
                      className="bg-slate-800 border border-slate-700 rounded px-2 py-0.5 text-xs uppercase font-mono"
                    >
                      <option value="usd">USD</option>
                      <option value="eur">EUR</option>
                      <option value="inr">INR</option>
                    </select>
                  </div>

                  <div className="text-4xl font-bold tracking-tight text-white mt-1">
                    {user ? formatMoney(user.balanceCents, currency) : '$0.00'}
                  </div>

                  <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden mt-3">
                    <div
                      className={`h-full transition-all duration-300 ${
                        user && user.balanceCents <= user.thresholdCents
                          ? 'bg-amber-400'
                          : 'bg-indigo-500'
                      }`}
                      style={{ width: `${balancePercent}%` }}
                    />
                  </div>

                  <div className="mt-3 flex items-center justify-between text-xs text-slate-400">
                    <span>
                      Tokens Metered:{' '}
                      <strong className="text-slate-200">
                        {(user?.totalTokensConsumed || 0).toLocaleString()}
                      </strong>
                    </span>
                    <span>
                      {user?.savedPaymentMethodId ? (
                        <span className="text-emerald-400 flex items-center gap-1">
                          <CreditCard className="w-3.5 h-3.5" /> Card Vaulted
                        </span>
                      ) : (
                        <span className="text-amber-400">No card vaulted yet</span>
                      )}
                    </span>
                  </div>
                </div>

                <div className="mt-5 pt-4 border-t border-slate-800 flex gap-2">
                  <button
                    onClick={() => handleCheckout(currency === 'inr' ? 50000 : 500)}
                    disabled={isFunding}
                    className="flex-1 py-2 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition flex items-center justify-center gap-1.5"
                  >
                    <CreditCard className="w-3.5 h-3.5" />
                    {isFunding
                      ? 'Opening Checkout...'
                      : `Fund ${currency === 'inr' ? '₹500' : '$5.00'} (Stripe Checkout)`}
                  </button>
                </div>
              </div>

              {/* Guardrail Configuration Card */}
              <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col justify-between">
                <div>
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-semibold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                      <Zap className="w-4 h-4 text-amber-400" />
                      Circuit-Breaker Rules
                    </span>
                    <button
                      onClick={() =>
                        updateSettings({ autoTopUpEnabled: !user?.autoTopUpEnabled })
                      }
                      className={`px-2.5 py-1 rounded-full text-xs font-semibold transition border ${
                        user?.autoTopUpEnabled
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                      }`}
                    >
                      Auto-Top-Up: {user?.autoTopUpEnabled ? 'ON' : 'OFF'}
                    </button>
                  </div>

                  <div className="space-y-2.5 text-xs">
                    <div className="flex items-center justify-between bg-slate-800/60 px-3 py-2 rounded-lg">
                      <span className="text-slate-400">Reload Trigger Threshold</span>
                      <span className="font-mono font-semibold text-amber-300">
                        &lt; {formatMoney(user?.thresholdCents ?? 50, currency)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between bg-slate-800/60 px-3 py-2 rounded-lg">
                      <span className="text-slate-400">Off-Session Reload Amount</span>
                      <span className="font-mono font-semibold text-emerald-300">
                        +{formatMoney(user?.topUpAmountCents ?? 500, currency)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between bg-slate-800/60 px-3 py-2 rounded-lg">
                      <span className="text-slate-400">Hard-Stop Cap (if OFF)</span>
                      <span className="font-mono font-semibold text-rose-300">
                        {formatMoney(user?.hardStopCapCents ?? 25, currency)}
                      </span>
                    </div>
                  </div>
                </div>

                {/* One-Click Demo Presets */}
                <div className="mt-4 pt-3 border-t border-slate-800">
                  <div className="text-[11px] text-slate-400 mb-2 font-medium">
                    One-Click Demo Presets:
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() =>
                        updateSettings({
                          autoTopUpEnabled: true,
                          resetBalanceCents: 180,
                          thresholdCents: 50,
                          topUpAmountCents: 500
                        })
                      }
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-medium text-emerald-300 flex items-center justify-center gap-1"
                    >
                      <RotateCcw className="w-3 h-3" /> Auto-Reload ($1.80)
                    </button>
                    <button
                      onClick={() =>
                        updateSettings({
                          autoTopUpEnabled: false,
                          resetBalanceCents: 40,
                          hardStopCapCents: 25
                        })
                      }
                      className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[11px] font-medium text-rose-300 flex items-center justify-center gap-1"
                    >
                      <ShieldAlert className="w-3 h-3" /> Hard-Stop ($0.40)
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* Autonomous AI Agent Runner */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
              <div className="flex items-center justify-between mb-3">
                <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300 flex items-center gap-2">
                  <Activity className="w-4 h-4 text-indigo-400" />
                  Autonomous Multi-Step AI Agent
                </h2>
                <span className="text-[11px] font-mono text-slate-400">
                  Engine: {walletData?.llmMode || '...'}
                </span>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder="Enter research agent objective..."
                  className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-3.5 py-2.5 text-sm text-slate-100 focus:outline-none focus:border-indigo-500"
                />
                <button
                  onClick={handleRunAgent}
                  disabled={isRunning}
                  className="px-5 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-sm font-semibold text-white transition flex items-center justify-center gap-2 shrink-0"
                >
                  <Play className="w-4 h-4 fill-current" />
                  {isRunning ? 'Executing...' : 'Run 4-Step Agent'}
                </button>
              </div>

              {/* Status Pill */}
              {runStatus && (
                <div className="mt-4 flex items-center gap-2">
                  {runStatus === 'COMPLETED' && (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                      <CheckCircle2 className="w-3.5 h-3.5" /> COMPLETED CLEANLY
                    </span>
                  )}
                  {runStatus === 'HALTED_BY_GUARDRAIL' && (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-rose-500/20 text-rose-300 border border-rose-500/30">
                      <AlertOctagon className="w-3.5 h-3.5" /> HALTED BY GUARDRAIL
                    </span>
                  )}
                  {runStatus === 'RUNNING' && (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 animate-pulse">
                      STREAMING TOKENS TO STRIPE METER...
                    </span>
                  )}
                </div>
              )}

              {haltedReason && (
                <div className="mt-3 p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 font-mono">
                  {haltedReason}
                </div>
              )}

              {/* Live Step-by-Step Execution Trace */}
              <div className="mt-4 space-y-2.5">
                {liveTrace.length === 0 ? (
                  <div className="text-center py-8 border border-dashed border-slate-800 rounded-lg text-xs text-slate-500">
                    Click <strong>Run 4-Step Agent</strong> to watch real-time token metering and
                    Stripe circuit-breakers fire.
                  </div>
                ) : (
                  liveTrace.map((item, idx) =>
                    item.event === 'AUTO_TOP_UP_TRIGGERED' ? (
                      <div
                        key={`topup-${idx}`}
                        className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/40 flex items-center justify-between text-xs"
                      >
                        <div className="flex items-center gap-2 text-amber-300 font-semibold">
                          <Zap className="w-4 h-4" />
                          OFF-SESSION AUTO-TOP-UP FIRED (+
                          {formatMoney(item.reloadedCents, currency)})
                        </div>
                        <span className="font-mono text-amber-200/80">{item.paymentIntentId}</span>
                      </div>
                    ) : (
                      <div
                        key={`step-${idx}`}
                        className="p-3.5 rounded-lg bg-slate-950 border border-slate-800"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                          <span className="text-xs font-semibold text-indigo-300">
                            Step {item.step}: {item.title}
                          </span>
                          <div className="flex items-center gap-2 text-[11px] font-mono">
                            <span className="px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300">
                              {item.tokensConsumed?.toLocaleString()} tokens
                            </span>
                            <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300">
                              -{formatMoney(item.costCents, currency)}
                            </span>
                            <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300">
                              Bal: {formatMoney(item.remainingBalanceCents, currency)}
                            </span>
                          </div>
                        </div>
                        <p className="text-xs text-slate-300 leading-relaxed">{item.output}</p>
                        <div className="mt-1.5 text-[10px] font-mono text-slate-500">
                          Stripe Meter Event ID: {item.meterEventIdentifier}
                        </div>
                      </div>
                    )
                  )
                )}
              </div>
            </div>
          </div>

          {/* RIGHT 5 COLS: Live Stripe Event & Webhook Drawer */}
          <div className="lg:col-span-5">
            <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5 flex flex-col h-[700px]">
              <div className="flex items-center justify-between pb-3 border-b border-slate-800">
                <div>
                  <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
                    Live Stripe Event &amp; Webhook Stream
                  </h2>
                  <p className="text-[11px] text-slate-400">
                    Click any event to inspect raw Stripe API / webhook JSON
                  </p>
                </div>
                <span className="text-[11px] font-mono text-slate-400">
                  {events.length} events
                </span>
              </div>

              <div className="mt-3 flex-1 overflow-y-auto space-y-2 pr-1">
                {events.length === 0 ? (
                  <div className="text-center py-12 text-xs text-slate-500">
                    Waiting for live Stripe API calls and webhooks...
                  </div>
                ) : (
                  events.map((evt) => {
                    const isOpen = expandedEventId === evt.id;
                    return (
                      <div
                        key={evt.id}
                        className="rounded-lg border border-slate-800 bg-slate-950/90 overflow-hidden"
                      >
                        <button
                          onClick={() => setExpandedEventId(isOpen ? null : evt.id)}
                          className="w-full text-left px-3 py-2.5 hover:bg-slate-900/70 transition flex items-start gap-2"
                        >
                          <span className="mt-0.5 text-slate-500">
                            {isOpen ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-2">
                              <span
                                className={`text-[10px] font-mono px-2 py-0.5 rounded border ${eventBadgeColor(
                                  evt.type
                                )}`}
                              >
                                {evt.type}
                              </span>
                              <span className="text-[10px] font-mono text-slate-500 shrink-0">
                                {new Date(evt.timestamp).toLocaleTimeString()}
                              </span>
                            </div>
                            <div className="text-xs text-slate-200 mt-1 truncate">
                              {evt.summary}
                            </div>
                          </div>
                        </button>

                        {isOpen && (
                          <pre className="p-3 bg-black/70 border-t border-slate-800 text-[10px] font-mono text-emerald-300 overflow-x-auto max-h-60">
                            {JSON.stringify(evt.payload, null, 2)}
                          </pre>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}