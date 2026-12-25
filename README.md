# Insider Trading Pro – backend (API for the VPS)

This handles everything behind the paywall:

- **Accounts:** sign up and log in with email + password. Passwords are hashed with scrypt, common passwords are refused, and the login cookie is HttpOnly, Secure and `__Host-` bound to the website.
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
| `POST /api/auth/logout-all` | logged in | log out on every device |
| `GET /api/auth/me` | anyone | current user, subscription, `hasAccess` |
| `POST /api/auth/password` `{currentPassword, newPassword}` | logged in | change password (logs out other devices) |
| `POST /api/billing/checkout` `{plan: "yearly" \| "monthly"}` | logged in | returns the Stripe payment page `url` |
| `POST /api/billing/portal` | logged in | returns the Stripe billing portal `url` |
| `GET /api/billing/payments` | logged in | payment history |
| `GET /api/trades?limit&offset&category&q&ticker` | members (or the provider's token) | the trade feed |
| `GET /api/logos/NVDA.png` | anyone | a 96×96 logo tile for any ticker the website has no built-in logo for: fetched from Financial Modeling Prep the first time, then served from Postgres (404 = no logo; checked again after a week) |
| `POST /api/trades` | provider's token | receive new trades; a trade sent again with its `id` and other values replaces the stored one |
| `POST /api/trades/delete` `{ids: [...], trades: [...]}` | provider's token | remove trades: by our id (as `GET /api/trades` lists it) or the provider's own id, or by sending the trade as it was sent |
| `DELETE /api/trades/:id` | provider's token | remove one trade by our id or the provider's |
| `POST /api/profiles` | provider's token | add or update profiles of politicians, billionaires and funds (see below) |
| `DELETE /api/profiles/:slug` | provider's token | remove a profile |
| `GET /api/profiles?category` | anyone | list of profiles (slug, name, category, subtitle, aliases, last update), optionally of one category |
| `GET /api/profiles/:slug` | anyone | one profile page: the free part for everyone, plus `member` (all holdings, the newest 500 trades with our signal and `tradesTotal`, our read and takes) for members and the provider's token, `null` otherwise. Counts and stats cover every trade |
| `GET /api/profiles/:slug/trades?offset=500` | members (or the provider's token) | older trades, 500 at a time, newest first; `next` is the offset of the next page or `null` |
| `GET /api/profiles/:slug/history?section&limit&before` | members (or the provider's token) | what changed in the profile's holdings and trades, newest first (see below) |
| `GET /api/profiles/:slug/history/:id` | members (or the provider's token) | one change, with the whole holdings list as it was after it |
| `GET /api/swap/configs`, `/tokens`, `/quotation`, `/status`, `/solana/blockhash`; `POST /api/swap/swap` | anyone, through the website only | crypto swaps on the site's /swap page, through RocketX (see below) |
| `GET /api/members/emails` | `MEMBERS_API_SECRET` | emails of everyone with an active membership (for sharing member files). The list is always current: remove access for anyone no longer on it |
| `POST /api/stripe/webhook` | Stripe (signed) | keeps subscriptions and payments in sync |
| `POST /api/billing/crypto` | logged in, through the website | starts a crypto payment: returns a NOWPayments page for one month or one year |
| `POST /api/nowpayments/ipn` | NOWPayments (signed) | payment status changes; access is granted once a payment is `finished` |
| `GET /api/health` | anyone | `{ ok: true }` if the API and database are up |

**Crypto swaps (RocketX).** The website's /swap page lets anyone swap coins and tokens from their own wallet. This API passes the requests to RocketX with our partner key and sets our fee and payout addresses itself, so the browser can never see the key or change the fee. Settings (in `.env`): `ROCKETX_API_KEY` (from https://app.rocketx.exchange/partner; empty = swaps off), `ROCKETX_FEE_PERCENT` (default 1, at most 3), `ROCKETX_EVM_REFERRER` and `ROCKETX_SOLANA_REFERRER` (the wallets RocketX pays our fee share to on DEX routes; other routes are credited to the API key in the partner portal), and optionally `SOLANA_RPC_URL`. Requests only work through the website, are rate limited per visitor (120 a minute; 20 swaps per 10 minutes) and every parameter is checked. We never hold funds: visitors sign every swap in their own wallet.

**Crypto payments (NOWPayments).** Next to Stripe, members can pay with crypto on NOWPayments' hosted page (100+ coins). A crypto payment buys one month or one year (`CRYPTO_PRICE_MONTHLY_USD` / `CRYPTO_PRICE_YEARLY_USD`, default $52 / $495) and does **not** renew by itself: crypto cannot be charged again automatically. Paying again while crypto access is still running adds the new period after it. Each notification is checked against `NOWPAYMENTS_IPN_SECRET`, then the payment is fetched again from NOWPayments, and only a `finished` payment for the right order and amount grants access. It is stored as a subscription with `provider = 'crypto'`, so access, the account page and `/api/members/emails` treat it like a card membership. Someone with an active card membership cannot also buy crypto time.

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

### 2b. Set up NOWPayments (optional, for crypto)

1. Sign up at https://account.nowpayments.io and add your **payout wallet** (where the coins you receive are sent).
2. In the dashboard's settings, create an **API key** → `NOWPAYMENTS_API_KEY`.
3. In the same settings, under **IPN** (instant payment notifications), generate the **IPN secret key** → `NOWPAYMENTS_IPN_SECRET`.
4. Set `NOWPAYMENTS_IPN_URL=https://api.yourdomain.com/api/nowpayments/ipn` (this API's address, not the website's).
5. Restart the API. Try one small real payment (or use NOWPayments' sandbox with `NOWPAYMENTS_BASE_URL=https://api-sandbox.nowpayments.io` and a sandbox key and IPN secret).

**Test mode (sandbox).** With the sandbox address set, crypto is offered only to the accounts in `CRYPTO_TEST_EMAILS` (comma separated), and to nobody if it is empty, because a test payment grants real access on this site. `CRYPTO_TEST_EMAILS=*` offers it to everyone: then anyone can get a membership with test coins, so keep that window short. The API prints a TEST MODE warning at start. `CRYPTO_TEST_EMAILS` also works with the live key, to let only a few accounts try crypto before everyone sees it.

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

- `API_SIGNATURE_TOKEN` = the same value as `NETLIFY_PROXY_SECRET` in `.env` (Netlify signs every request it forwards to the API with it)
- `NEXT_PUBLIC_MEMBERS_ENABLED` = `true`

The API's address is in the website's `netlify.toml` (the `/api/*` rule). Then **Deploys → Trigger deploy**. Also make sure `PUBLIC_SITE_URL` in `.env` is the website's address. If you use a custom domain, put the other addresses in `ALLOWED_ORIGINS` (e.g. with and without `www`), then run `docker compose up -d` again.

### 5. Give the data provider the details

- **Webhook URL:** `https://api.yourdomain.com/api/trades`
- **Secret token:** yes. Paste `TRADES_WEBHOOK_SECRET` into the provider's secure field only, never into chat or email. They send it as the header `Authorization: Bearer <token>` (`X-Webhook-Secret` and `X-Api-Key` work too).
- **Format:** JSON, one trade or a list (`[...]` or `{ "trades": [...] }`). The fields used are name, ticker, action, size, trade date, filing date, and optionally id and category. Common alternative names (`symbol`, `transaction_date`, `filed_at`, …) are accepted, and the original item is kept as sent. The same trade sent twice is stored once.
- **Corrections:** a trade with the provider's own `id`, sent again with different values (e.g. a fixed share count), replaces the stored one; the reply counts it under `updated`. A trade sent without an id is known by its fields, so a corrected copy is a new trade: delete the old one (below).
- **Deleting:** `POST /api/trades/delete` with `{ "ids": ["<provider id or our id>", …] }` and/or `{ "trades": [<the trade as it was sent>, …] }` (up to 1,000). The reply has `deleted` and `notFound`. One at a time: `DELETE /api/trades/<id>`.

To see what has arrived: `curl -H "Authorization: Bearer YOUR_TOKEN" "https://api.yourdomain.com/api/trades?limit=5"`.

**Profiles** of politicians, billionaires, hedge funds and investment funds (the pages at `/politicians/<slug>`, `/billionaires/<slug>`, `/hedge-funds/<slug>` and `/investment-funds/<slug>` on the website) use the same token:

- **URL:** `POST https://api.yourdomain.com/api/profiles`
- **Format:** JSON, one profile or a list (`[...]` or `{ "profiles": [...] }`, up to 100 a request, 5 MB). A full example is [`examples/profile-nancy-pelosi.json`](examples/profile-nancy-pelosi.json).
- **Each POST updates only what it contains.** Sections are `holdings`, `trades`, `positions`, `performance`, `news`, `netWorth`, `signal`, `read`, `latestMove`, `bio` and the like. A section that is sent replaces that whole section, and the rest stay as they were. So a daily POST of `{ "name": "Nancy Pelosi", "holdings": [...] }` refreshes her portfolio and leaves her trades and news alone.
- **Who:** `name` creates the profile on first sight. The page address comes from `slug` if sent, else from the name (`Nancy Pelosi` → `nancy-pelosi`). An update can send just `slug` instead of the name.
- **Category:** `category` is `politician`, `billionaire`, `hedge fund` or `investment fund` (loose spellings work, also as `type` or `tracker`). It decides the page address and wording. Without it a new profile is a politician; an update without it keeps the category it has.
- **Other names:** `aliases` (a list, e.g. `["Ken Griffin"]` for Citadel) are the names the person or fund appears under elsewhere. The trade feed's trades under those names count as the profile's trades, feed rows under those names link to it, and the page answers at those addresses too (`/hedge-funds/ken-griffin` opens Citadel).
- **Fields** (common alternative names work too, e.g. `portfolio`/`assets` for holdings, `transactions`/`filings` for trades, `symbol` for ticker): `pronouns` (she/he/they/it), `shortName` (for headings like "Get Pelosi alerts"; by default a person's last name or a fund's first word), politicians: `party`, `chamber`, `district`; billionaires and funds: `firm`, `role`, `location`; `status`, `bio`, `netWorth` (a number or `{value, source, asOf, currency}`; currency defaults to USD, e.g. `"EUR"` shows €), `portfolioValue` (alias `aum`; shown first for funds), `holdings` (`ticker`, `company`, and `weight` in % of the whole portfolio, or `value` in $: weights are then worked out from `portfolioValue` when it comes in the same request, else from the total sent; holdings that add up to under 100% are shown as the top positions, e.g. a 13F top 10), `trades` (`tradeDate`, `filedDate`, `ticker`, `company`, `type` buy/sell/gift, `description`, `amount`, `signal`), `positions` (`ticker`, `company`, `entry`, `returnPct`), `performance` (`date`, `portfolio`, optionally `nasdaq100`, `sp500`, all as values of $1 or an index), `news` (`date`, `source`, `title`, `url`, `take`), `signal` (`{label, note}`), `read` (`{title, body}`), `latestMove` (`{title, body}`).
- **Reply:** `{ ok, received, created, updated, changes: [...], rejected: [...], warnings: [...] }`. `changes` lists the holdings and trades that this POST changed (see History below). Items that can't be used are listed in `rejected` with the reason; the rest are still saved.
- If a profile sends no `trades`, its page shows its trades from the trade feed (matched by name and aliases).

**History.** Whenever a POST changes a profile's holdings or trades, the change is saved with the time it arrived: what was added, removed and changed (e.g. a holding's weight going from 60% to 70%, or a trade's filing date corrected). Holdings are matched by ticker; trades by trade date, ticker, type, amount and description. A POST that sends the same data again saves nothing, and other sections (bio, news, …) are not tracked. For holdings the whole list after each change is kept too, so you can see what a politician held on any past date. History is kept when a profile is deleted.

```bash
curl -H "Authorization: Bearer YOUR_TOKEN" "https://api.yourdomain.com/api/profiles/nancy-pelosi/history?section=holdings"
# {"slug":"nancy-pelosi","changes":[{"id":7,"section":"holdings","changedAt":"…","counts":{"added":1,"removed":1,"changed":3},
#   "added":[…],"removed":[…],"changed":[{"before":{…},"after":{…}}]}, …],"next":null}
curl -H "Authorization: Bearer YOUR_TOKEN" "https://api.yourdomain.com/api/profiles/nancy-pelosi/history/7"   # + "snapshot": the full holdings list then
```

`limit` is up to 200 (default 50); for older changes pass the `next` value as `before`. Trades sent to the trade feed (`/api/trades`) are already kept one by one with the time they arrived, so they need no extra history.

Free vs members: everyone sees the overview, the top holding, the chart, the 2 newest trades, one open position and the headlines. Members (and the provider's token) also get every holding, every trade with our signal, all positions, our read, our signal and our take on each headline. The locked part is only ever sent by the API to members; it is never in the website's files.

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

**Add or update a profile by hand** (the provider normally does this): `curl -X POST -H "Authorization: Bearer YOUR_TOKEN" -H "Content-Type: application/json" --data @examples/profile-nancy-pelosi.json https://api.yourdomain.com/api/profiles`. It is live on the website at once, no rebuild. Remove one with `curl -X DELETE -H "Authorization: Bearer YOUR_TOKEN" https://api.yourdomain.com/api/profiles/<slug>`. New profiles are added to the website's sitemap on its next deploy.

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
- `src/routes/` – `auth`, `billing` (+ Stripe webhook), `trades`, `profiles`, `members`
- `src/lib/` – password hashing, sessions, access rule, Stripe sync, trade and profile parsing, profile history (diffs), rate limiting
- `src/migrations/` – database schema (`.sql` files run once, in order)
- `test/` – tests and the mock server

Security notes: accounts and payments only work through the website: Netlify signs each forwarded request (`NETLIFY_PROXY_SECRET`), and requests to the API address without that signature can't log in or use a login cookie. Login and sign-up are rate-limited per email and per real visitor IP (taken from Netlify's header, trusted only on signed requests). Passwords use scrypt (N=2^16, r=8, p=2); older hashes are upgraded at the next login. Common passwords and passwords made from the email are refused. The cookie is `__Host-itp_session` (HttpOnly, Secure, SameSite=Lax). Browser requests that change something must be JSON from the website's own origin (CSRF protection). Only a hash of each session token is stored. Stripe events are verified by signature, and the current state is always re-read from Stripe, so late or repeated events can't undo newer changes.
