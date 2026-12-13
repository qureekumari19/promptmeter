import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs';
import crypto from 'crypto';
import Stripe from 'stripe';
import { GoogleGenAI } from '@google/genai';

dotenv.config();

const app = express();

if (!process.env.STRIPE_SECRET_KEY) {
  console.warn('[Warning] STRIPE_SECRET_KEY is not set in .env. Stripe API calls will fail.');
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder');
const ai = process.env.GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
  : null;

const METER_EVENT_NAME = process.env.STRIPE_METER_EVENT_NAME || 'promptmeter_tokens_consumed';
const STATE_FILE = './ledger-state.json';

// Pricing: $0.0002 per token ($0.20 per 1,000 tokens) so live 4-step demos visibly cross thresholds
const COST_PER_TOKEN_CENTS = 0.02;

app.use(
  cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true
  })
);

// ---------------------------------------------------------------------------
// 1. PERSISTENT DEMO LEDGER & REAL-TIME EVENT STREAM (SSE)
// ---------------------------------------------------------------------------
const sseClients = new Set();

function getDefaultState() {
  return {
    meterId: null,
    users: {
      demo_user: {
        userId: 'demo_user',
        email: 'builder@promptmeter.ai',
        currency: 'usd',
        stripeCustomerId: null,
        savedPaymentMethodId: null,
        balanceCents: 200, // Start with $2.00 for immediate demo readiness
        totalTokensConsumed: 0,
        autoTopUpEnabled: true,
        thresholdCents: 50, // Auto-reload when balance drops below $0.50
        topUpAmountCents: 500, // Reload +$5.00
        hardStopCapCents: 25 // Halt immediately at/below $0.25 if Auto-Top-Up is OFF
      }
    },
    stripeEventLog: []
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (parsed?.users?.demo_user) return parsed;
    }
  } catch (err) {
    console.warn('[Ledger] Could not read state file, initializing fresh state:', err.message);
  }
  return getDefaultState();
}

let state = loadState();

function saveState() {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function broadcastEvent(type, summary, rawPayload = {}) {
  const entry = {
    id: `evt_${crypto.randomBytes(6).toString('hex')}`,
    timestamp: new Date().toISOString(),
    type,
    summary,
    payload: rawPayload
  };
  state.stripeEventLog.unshift(entry);
  state.stripeEventLog = state.stripeEventLog.slice(0, 60);
  saveState();

  const serialized = `data: ${JSON.stringify(entry)}\n\n`;
  for (const res of sseClients) {
    res.write(serialized);
  }
  return entry;
}

// ---------------------------------------------------------------------------
// 2. AUTO-PROVISION STRIPE BILLING METER & CUSTOMER
// ---------------------------------------------------------------------------
async function ensureBillingMeter() {
  if (!process.env.STRIPE_SECRET_KEY) return;
  try {
    const existingMeters = await stripe.billing.meters.list({ limit: 25 });
    const found = existingMeters.data.find(
      (m) => m.event_name === METER_EVENT_NAME && m.status === 'active'
    );

    if (found) {
      state.meterId = found.id;
      saveState();
      console.log(`[Stripe Meter] Connected to active meter: ${found.id} (${METER_EVENT_NAME})`);
      return;
    }

    const meter = await stripe.billing.meters.create({
      display_name: 'PromptMeter AI Token Usage',
      event_name: METER_EVENT_NAME,
      default_aggregation: { formula: 'sum' },
      customer_mapping: {
        type: 'by_id',
        event_payload_key: 'stripe_customer_id'
      },
      value_settings: {
        event_payload_key: 'value'
      }
    });

    state.meterId = meter.id;
    saveState();
    console.log(`[Stripe Meter] Created new meter: ${meter.id} (${METER_EVENT_NAME})`);
  } catch (err) {
    console.error('[Stripe Meter] Setup warning:', err.message);
  }
}

async function ensureStripeCustomer(user) {
  if (user.stripeCustomerId) return user.stripeCustomerId;

  const customer = await stripe.customers.create({
    email: user.email,
    name: 'PromptMeter Demo Builder',
    metadata: { app_user_id: user.userId }
  });

  user.stripeCustomerId = customer.id;
  saveState();
  broadcastEvent('customer.created', `Created Stripe Customer ${customer.id}`, customer);
  return customer.id;
}

// ---------------------------------------------------------------------------
// 3. STRIPE WEBHOOK HANDLER (MUST BE REGISTERED BEFORE express.json())
// ---------------------------------------------------------------------------
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error(`[Webhook Signature Error] ${err.message}`);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  const user = state.users.demo_user;

  try {
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const creditCents = Number(session.metadata?.credit_cents || session.amount_total || 500);

        if (session.payment_intent) {
          const pi = await stripe.paymentIntents.retrieve(session.payment_intent);
          if (pi.payment_method) {
            user.savedPaymentMethodId = pi.payment_method;
            if (session.customer) {
              await stripe.customers.update(session.customer, {
                invoice_settings: { default_payment_method: pi.payment_method }
              });
            }
          }
        }

        if (session.customer) user.stripeCustomerId = session.customer;
        if (session.currency) user.currency = session.currency.toLowerCase();
        user.balanceCents += creditCents;
        saveState();

        broadcastEvent(
          'checkout.session.completed',
          `Wallet funded +${(creditCents / 100).toFixed(2)} ${user.currency.toUpperCase()} | Card vaulted (${
            user.savedPaymentMethodId || 'pending'
          })`,
          { sessionId: session.id, customer: session.customer, paymentMethod: user.savedPaymentMethodId, user }
        );
        break;
      }

      case 'payment_intent.succeeded': {
        const pi = event.data.object;
        if (pi.metadata?.trigger === 'auto_top_up') {
          broadcastEvent(
            'payment_intent.succeeded',
            `Webhook verified Auto-Top-Up: +${(pi.amount / 100).toFixed(2)} ${pi.currency.toUpperCase()} (${pi.id})`,
            pi
          );
        }
        break;
      }

      case 'payment_intent.payment_failed': {
        const pi = event.data.object;
        broadcastEvent(
          'payment_intent.payment_failed',
          `Auto-Top-Up declined: ${pi.last_payment_error?.message || 'Card error'}`,
          pi
        );
        break;
      }

      default:
        broadcastEvent(event.type, `Received Stripe webhook ${event.type}`, event.data.object);
    }
  } catch (err) {
    console.error('[Webhook Processing Error]', err.message);
  }

  res.json({ received: true });
});

// Enable JSON parsing for all non-webhook routes
app.use(express.json());

// ---------------------------------------------------------------------------
// 4. WALLET, CHECKOUT & GUARDRAIL CONFIGURATION ENDPOINTS
// ---------------------------------------------------------------------------
app.get('/api/wallet', async (req, res) => {
  try {
    const user = state.users.demo_user;
    await ensureStripeCustomer(user);
    res.json({
      meterId: state.meterId,
      meterEventName: METER_EVENT_NAME,
      llmMode: ai ? 'gemini-2.5-flash' : 'simulated-offline-llm',
      user,
      recentEvents: state.stripeEventLog.slice(0, 25)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/wallet/settings', (req, res) => {
  const user = state.users.demo_user;
  const {
    autoTopUpEnabled,
    thresholdCents,
    topUpAmountCents,
    hardStopCapCents,
    resetBalanceCents,
    currency
  } = req.body;

  if (typeof autoTopUpEnabled === 'boolean') user.autoTopUpEnabled = autoTopUpEnabled;
  if (typeof thresholdCents === 'number') user.thresholdCents = Math.max(0, thresholdCents);
  if (typeof topUpAmountCents === 'number') user.topUpAmountCents = Math.max(50, topUpAmountCents);
  if (typeof hardStopCapCents === 'number') user.hardStopCapCents = Math.max(0, hardStopCapCents);
  if (typeof resetBalanceCents === 'number') user.balanceCents = Math.max(0, resetBalanceCents);
  if (typeof currency === 'string' && ['usd', 'eur', 'inr'].includes(currency.toLowerCase())) {
    user.currency = currency.toLowerCase();
  }

  saveState();
  broadcastEvent('wallet.updated', 'Guardrail configuration updated', { user });
  res.json({ ok: true, user });
});

// Creates a Stripe Checkout session that funds credits AND saves card for off-session auto-top-ups
app.post('/api/checkout/create-session', async (req, res) => {
  try {
    const user = state.users.demo_user;
    const customerId = await ensureStripeCustomer(user);
    const currency = (req.body.currency || user.currency || 'usd').toLowerCase();
    const amountCents = Number(req.body.amountCents || 500);

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer: customerId,
      payment_intent_data: {
        setup_future_usage: 'off_session',
        metadata: {
          app_user_id: user.userId,
          purpose: 'initial_wallet_fund'
        }
      },
      line_items: [
        {
          price_data: {
            currency,
            unit_amount: amountCents,
            product_data: {
              name: 'PromptMeter AI Compute Credits',
              description: 'Prepaid autonomous agent token wallet with auto-reload protection'
            }
          },
          quantity: 1
        }
      ],
      metadata: {
        app_user_id: user.userId,
        credit_cents: String(amountCents)
      },
      success_url: `${process.env.FRONTEND_URL || 'http://localhost:5173'}?checkout=success`,
      cancel_url: `${process.env.FRONTEND_URL || 'http://localhost:5173'}?checkout=cancelled`
    });

    broadcastEvent(
      'checkout.session.created',
      `Opened Stripe Checkout for ${(amountCents / 100).toFixed(2)} ${currency.toUpperCase()}`,
      { sessionId: session.id, url: session.url, currency }
    );
    res.json({ url: session.url, sessionId: session.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 5. CORE ENGINE: AUTONOMOUS AGENT + STRIPE METER + OFF-SESSION AUTO-TOP-UP
// ---------------------------------------------------------------------------
async function executeAutoTopUp(user, runId, stepIndex) {
  if (!user.savedPaymentMethodId) {
    const methods = await stripe.paymentMethods.list({
      customer: user.stripeCustomerId,
      type: 'card',
      limit: 1
    });
    if (methods.data.length > 0) {
      user.savedPaymentMethodId = methods.data[0].id;
      saveState();
    } else {
      throw new Error('No saved card on file. Click "Fund via Stripe Checkout" once to vault a test card.');
    }
  }

  // Deterministic idempotency key guarantees retries never double-charge
  const idempotencyKey = `topup_${user.userId}_${runId}_step_${stepIndex}`;

  const paymentIntent = await stripe.paymentIntents.create(
    {
      amount: user.topUpAmountCents,
      currency: user.currency || 'usd',
      customer: user.stripeCustomerId,
      payment_method: user.savedPaymentMethodId,
      off_session: true,
      confirm: true,
      description: `PromptMeter Auto-Top-Up (Run ${runId}, Step ${stepIndex})`,
      metadata: {
        trigger: 'auto_top_up',
        app_user_id: user.userId,
        run_id: runId
      }
    },
    { idempotencyKey }
  );

  if (paymentIntent.status === 'succeeded') {
    user.balanceCents += user.topUpAmountCents;
    saveState();
    broadcastEvent(
      'auto_top_up.executed',
      `Circuit-breaker reloaded +${(user.topUpAmountCents / 100).toFixed(2)} ${(
        user.currency || 'usd'
      ).toUpperCase()} (Idempotency: ${idempotencyKey})`,
      { paymentIntent, user, idempotencyKey }
    );
    return paymentIntent;
  }

  throw new Error(`Unexpected PaymentIntent status: ${paymentIntent.status}`);
}

async function reportUsageToStripeMeter(customerId, tokensUsed, identifier) {
  const meterEvent = await stripe.billing.meterEvents.create({
    event_name: METER_EVENT_NAME,
    identifier,
    timestamp: Math.floor(Date.now() / 1000),
    payload: {
      stripe_customer_id: customerId,
      value: String(tokensUsed)
    }
  });

  broadcastEvent(
    'billing.meter_event.created',
    `Streamed ${tokensUsed.toLocaleString()} tokens to Stripe Meter (${METER_EVENT_NAME})`,
    meterEvent
  );
  return meterEvent;
}

async function runLlmStep(goal, stepName, stepNumber) {
  if (ai) {
    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `You are an autonomous enterprise research agent. Goal: "${goal}". Execute Step ${stepNumber}: ${stepName}. Keep output concise (2-3 crisp bullet points).`
    });
    const text = response.text || '';
    const tokens =
      response.usageMetadata?.totalTokenCount || Math.max(1800, Math.ceil(text.length * 4));
    return { output: text, tokens };
  }

  // Deterministic offline fallback for reliable hackathon demos
  await new Promise((r) => setTimeout(r, 750));
  const tokens = 2200 + stepNumber * 350;
  const simulatedInsights = [
    `Scoped global pricing benchmarks across US, EU, and India for "${goal}".`,
    `Identified token overage leakage patterns across multi-step tool-calling loops.`,
    `Calculated FX & regional conversion margin impact under metered billing.`,
    `Generated final recommendation: prepaid credit wallet + real-time Stripe Billing Meter guardrail.`
  ];
  return {
    output: simulatedInsights[stepNumber - 1] || `Completed ${stepName}.`,
    tokens
  };
}

app.post('/api/agent/run', async (req, res) => {
  try {
    const user = state.users.demo_user;
    const customerId = await ensureStripeCustomer(user);
    const goal =
      req.body.goal?.trim() || 'Analyze global SaaS AI pricing models across US, EU, and India';
    const runId = `run_${crypto.randomBytes(4).toString('hex')}`;

    const steps = [
      'Decompose research objective & market scope',
      'Extract competitor token-pricing & overage benchmarks',
      'Model cross-border FX & tax margin sensitivity',
      'Generate executive pricing recommendation'
    ];

    broadcastEvent('agent.run_started', `Started agent run ${runId}: "${goal}"`, { runId, goal });

    const trace = [];
    let haltedReason = null;

    for (let i = 0; i < steps.length; i++) {
      const stepNum = i + 1;

      // 1. Pre-flight financial circuit-breaker check BEFORE invoking the LLM
      if (!user.autoTopUpEnabled && user.balanceCents <= user.hardStopCapCents) {
        haltedReason = `HARD_STOP_CAP_REACHED: Balance ($${(user.balanceCents / 100).toFixed(
          2
        )}) hit hard-stop cap ($${(user.hardStopCapCents / 100).toFixed(2)}) with Auto-Top-Up OFF.`;
        broadcastEvent('guardrail.halted', haltedReason, {
          runId,
          stepNum,
          balanceCents: user.balanceCents,
          user
        });
        break;
      }

      if (user.balanceCents < user.thresholdCents) {
        if (user.autoTopUpEnabled) {
          try {
            const topUpPi = await executeAutoTopUp(user, runId, stepNum);
            trace.push({
              step: stepNum,
              event: 'AUTO_TOP_UP_TRIGGERED',
              paymentIntentId: topUpPi.id,
              reloadedCents: user.topUpAmountCents,
              newBalanceCents: user.balanceCents
            });
          } catch (err) {
            haltedReason = `AUTO_TOP_UP_FAILED: ${err.message}`;
            broadcastEvent('guardrail.halted', haltedReason, { runId, stepNum, user });
            break;
          }
        } else {
          haltedReason = `INSUFFICIENT_BALANCE: Balance ($${(user.balanceCents / 100).toFixed(
            2
          )}) dropped below threshold ($${(user.thresholdCents / 100).toFixed(2)}) with Auto-Top-Up OFF.`;
          broadcastEvent('guardrail.halted', haltedReason, { runId, stepNum, user });
          break;
        }
      }

      // 2. Execute LLM step & deduct exact token cost
      const { output, tokens } = await runLlmStep(goal, steps[i], stepNum);
      const stepCostCents = Math.max(1, Math.round(tokens * COST_PER_TOKEN_CENTS));

      user.balanceCents = Math.max(0, user.balanceCents - stepCostCents);
      user.totalTokensConsumed += tokens;
      saveState();

      // 3. Report usage to Stripe Billing Meter Events API
      const meterEventId = `${runId}_step_${stepNum}_${Date.now()}`;
      await reportUsageToStripeMeter(customerId, tokens, meterEventId);

      const stepPayload = {
        step: stepNum,
        title: steps[i],
        tokensConsumed: tokens,
        costCents: stepCostCents,
        remainingBalanceCents: user.balanceCents,
        meterEventIdentifier: meterEventId,
        output
      };

      trace.push(stepPayload);
      broadcastEvent(
        'agent.step_completed',
        `Step ${stepNum}/4 finished (${tokens.toLocaleString()} tokens | -$${(
          stepCostCents / 100
        ).toFixed(2)})`,
        { runId, step: stepPayload, user }
      );
    }

    const result = {
      runId,
      goal,
      status: haltedReason ? 'HALTED_BY_GUARDRAIL' : 'COMPLETED',
      haltedReason,
      wallet: user,
      trace
    };

    broadcastEvent(
      'agent.run_finished',
      `Run ${runId} ${result.status} | Remaining balance: $${(user.balanceCents / 100).toFixed(2)}`,
      result
    );

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Server-Sent Events (SSE) endpoint for the live Stripe Event Drawer
app.get('/api/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  res.write(`: connected\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, async () => {
  console.log(`PromptMeter backend running on http://localhost:${PORT}`);
  await ensureBillingMeter();
});