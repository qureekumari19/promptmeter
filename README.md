# PromptMeter — AI Agent Financial Guardrail & Stripe Usage Proxy

# Demo:
1. Stripe: https://dashboard.stripe.com/acct_1UaW8TSlNnDvVqXE/test/dashboard
2. Demo Url : https://meek-moxie-8a3eba.netlify.app/
3. Backend : https://dashboard.render.com/web/srv-dcf4mddg1s2s739eh95g/deploys/dep-dcf50lnb9u1s738e1fig?r=2026-12-13%4007%3A58%3A18%7E2026-12-13%4008%3A00%3A39

PromptMeter sits between autonomous multi-step AI agents and LLMs, turning Stripe into a real-time execution circuit-breaker. It tracks exact token usage per step, streams events to Stripe Billing Meters, and triggers deterministic off-session auto-top-ups—or halts execution cold—before runaway loops drain a budget.

## Stripe Primitives Used
- `stripe.billing.meters.list` & `meters.create` — Auto-provisions `promptmeter_tokens_consumed` meter on startup
- `stripe.checkout.sessions.create` (`setup_future_usage: 'off_session'`) — Funds initial credits & vaults card
- `stripe.billing.meterEvents.create` — Streams token consumption after every agent step
- `stripe.paymentIntents.create` (`off_session: true, confirm: true`) — Executes idempotent auto-reloads mid-run
- `stripe.webhooks.constructEvent` — Verifies live Stripe webhooks (`checkout.session.completed`, `payment_intent.succeeded`)

## Quick Start

### 1. Start the Backend
```bash
cd backend
cp .env.example .env
# Fill in STRIPE_SECRET_KEY (and optionally GEMINI_API_KEY)
npm install
npm start
