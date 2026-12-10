# Insider Trading Pro – backend (API for the VPS)

This handles everything behind the paywall:

- **Accounts:** sign up and log in with email + password. Passwords are hashed with scrypt, and the login cookie is HttpOnly.
- **Payments:** Stripe Checkout for the $495 / year and $52 / month plans. The Stripe Customer Portal handles card changes, cancelling and invoices.
- **Saved on the account:** subscription status, plan, renewal date, and every invoice/receipt (Postgres).
- **Trade data:** the provider sends each new trade to `/api/trades`. Only members with an active subscription can read it.

It runs as two Docker containers: Postgres (the database) and the API (Node 24 + Hono). HTTPS comes from the Caddy web server already installed on the VPS, which forwards the API's address to the container. Nothing here uses ports 80 or 443, so other sites on the VPS are not affected.

## API

| Method & path | Who | What |
|---|---|---|
| `POST /api/auth/signup` `{email, password}` | anyone | create an account and log in |
| `POST /api/auth/login` `{email, password}` | anyone | log in |
| `POST /api/auth/logout` | logged in | log out |
| `GET /api/auth/me` | anyone | current user, subscription, `hasAccess` |
| `POST /api/auth/password` `{currentPassword, newPassword}` | logged in | change password (logs out other devices) |
| `POST /api/billing/checkout` `{plan: "yearly" \| "monthly"}` | logged in | returns the Stripe payment page `url` |
| `POST /api/billing/portal` | logged in | returns the Stripe billing portal `url` |
| `GET /api/billing/payments` | logged in | payment history |
| `GET /api/trades?limit&offset&category&q&ticker` | members (or the provider's token) | the trade feed |
| `POST /api/trades` | provider's token | receive new trades |
| `GET /api/members/emails` | `MEMBERS_API_SECRET` | emails of everyone with an active membership (for sharing member files). The list is always current: remove access for anyone no longer on it |
| `POST /api/stripe/webhook` | Stripe (signed) | keeps subscriptions and payments in sync |
| `GET /api/health` | anyone | `{ ok: true }` if the API and database are up |

Access rule: the subscription status is `active` or `trialing`, **and** the paid period has not ended. A failed renewal (`past_due`), a cancellation that has run out, or an unpaid invoice locks the data again automatically.

## Set up on the VPS

You need: a Linux VPS with Caddy serving ports 80 and 443, Docker installed (`curl -fsSL https://get.docker.com | sh`), and an address for the API.

The containers live in their own Docker project (`insidertradingpro`), the database opens no port on the VPS, and the API listens only on `127.0.0.1:8787`. Check that port is free first: `ss -tlnp | grep ':8787'` should print nothing.

### 1. Point a subdomain at the VPS

At your domain registrar, add a DNS **A record**: `api` → the VPS IP address. You then have `api.yourdomain.com`.

No domain yet? `<IP with dashes>.sslip.io` (e.g. `87-76-169-31.sslip.io`) already points to the VPS and works for testing.

### 2. Set up Stripe (dashboard.stripe.com)

Do this in **Test mode** first, then repeat in Live mode when you're ready.

1. **Product catalogue → Add product** "Insider Trading Pro membership" with two **recurring** prices: $495 per year and $52 per month. Copy both price IDs (`price_…`).
2. **Developers → API keys:** copy the **Secret key** (`sk_test_…` / `sk_live_…`).
3. **Developers → Webhooks → Add endpoint:**
   - URL: `https://api.yourdomain.com/api/stripe/webhook`
   - Events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.paid`, `invoice.payment_failed`, `invoice.voided`, `invoice.marked_uncollectible`
   - Copy the **Signing secret** (`whsec_…`).
4. **Settings → Billing → Customer portal:** turn on cancelling, updating payment methods and invoice history, then save. This is the "Manage billing" button on the account page.

### 3. Upload and start

```bash
git clone https://github.com/AnosGwwp/insidethefloor-backend.git
cd insidethefloor-backend
cp .env.example .env
nano .env            # fill in everything (each line is explained in the file)
docker compose up -d --build
curl http://127.0.0.1:8787/api/health   # should print {"ok":true}
```

The database tables are created automatically.

### 3b. Add the API to the VPS's Caddy

Add the block from [`Caddyfile`](Caddyfile) to `/etc/caddy/Caddyfile`, with your API address. Leave the other sites in that file as they are. Then check and reload. A reload switches over without dropping the other sites:

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

Check it: `curl https://api.yourdomain.com/api/health` should print `{"ok":true}`. The first request can take a minute while Caddy gets the HTTPS certificate.

### 4. Connect the website

In Netlify → **Site configuration → Environment variables**:

- `API_ORIGIN` = `https://api.yourdomain.com`
- `NEXT_PUBLIC_MEMBERS_ENABLED` = `true`

Then **Deploys → Trigger deploy**. Also make sure `PUBLIC_SITE_URL` in `.env` is the website's address. If you use a custom domain, put the other addresses in `ALLOWED_ORIGINS` (e.g. with and without `www`), then run `docker compose up -d` again.

### 5. Give the data provider the details

- **Webhook URL:** `https://api.yourdomain.com/api/trades`
- **Secret token:** yes. Paste `TRADES_WEBHOOK_SECRET` into the provider's secure field only, never into chat or email. They send it as the header `Authorization: Bearer <token>` (`X-Webhook-Secret` and `X-Api-Key` work too).
- **Format:** JSON, one trade or a list (`[...]` or `{ "trades": [...] }`). The fields used are name, ticker, action, size, trade date, filing date, and optionally id and category. Common alternative names (`symbol`, `transaction_date`, `filed_at`, …) are accepted, and the original item is kept as sent. The same trade sent twice is stored once.

To see what has arrived: `curl -H "Authorization: Bearer YOUR_TOKEN" "https://api.yourdomain.com/api/trades?limit=5"`.

## Day to day

```bash
docker compose logs -f api                 # live logs
git pull && docker compose up -d --build   # deploy an update
docker compose exec api node src/tools/set-password.ts member@example.com 'new password'   # reset a forgotten password
```

**Export your users** (email, sign-up date, membership status, plan, paid until, renews), as a CSV file you can open in Excel or Google Sheets:

```bash
docker compose exec -T api node src/tools/export-users.ts > users.csv                    # every account
docker compose exec -T api node src/tools/export-users.ts --members > members.csv        # active members only
docker compose exec -T api node src/tools/export-users.ts --emails-only > emails.txt     # just the addresses, one per line
```

Keep `-T`, or the file gets stray characters. The files hold personal data: download them (`scp root@YOUR-VPS:/path/users.csv .`), then delete them from the VPS.

**Backups:** run this daily, e.g. from `crontab -e` (in cron, `%` must be written as `\%`):

```bash
docker compose -f /root/insidethefloor-backend/docker-compose.yml exec -T db pg_dump -U itp insidertradingpro | gzip > /root/backups/itp-$(date +%F).sql.gz
```

Copy the backups somewhere other than the VPS as well.

## Develop and test locally

Needs Node 22.18 or newer (Node runs the TypeScript files directly, with no build step).

```bash
npm install
npm test          # 20 tests against a real Postgres (PGlite, in memory) and a fake Stripe
npm run mock      # the API on :8787 with an in-memory database, sample trades and pretend payments
npm run dev       # the real thing: needs .env with DATABASE_URL and Stripe test keys
```

To receive Stripe webhooks locally: `stripe listen --forward-to localhost:8787/api/stripe/webhook` (Stripe CLI), and put the `whsec_…` it prints into `.env`.

## Code

- `src/index.ts` – starts the server, applies migrations
- `src/app.ts` – routes and middleware
- `src/routes/` – `auth`, `billing` (+ Stripe webhook), `trades`, `members`
- `src/lib/` – password hashing, sessions, access rule, Stripe sync, trade parsing, rate limiting
- `src/migrations/` – database schema (`.sql` files run once, in order)
- `test/` – tests and the mock server

Security notes: login is rate-limited per email and per IP. Browser requests that change something must be JSON from the website's own origin (CSRF protection). Only a hash of each session token is stored. Stripe events are verified by signature, and the current state is always re-read from Stripe, so late or repeated events can't undo newer changes.
