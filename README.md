# 0node.io

Client-side Solana staking interface for the 0node validator. The site is a
static Vite application: it has no database, analytics, or custody of wallet
keys. The only server-side code is two read-only Netlify functions: the validator's
public metrics and the stake-account lookup for a wallet address. Transactions are built in the browser and signed by the user's
wallet extension.

## Development

Requirements: Bun 1.4.3 and Node.js 22 (matching Netlify and CI).

```bash
bun install --frozen-lockfile
bun run dev
```

Run the complete local quality gate before every deployment:

```bash
bun run check
bun audit
```

`bunfig.toml` makes Bun ignore dependency versions published less than 7 days
ago, so a freshly hijacked release cannot get into an update.

`bun run check` runs ESLint, unit/configuration tests, and the production
build. The tests cover every transaction instruction builder, validator-metric
normalization, authority and lockup checks, stake-state classification, merge
eligibility, custom RPC validation, dynamic network limits, and deployment
cache invariants.

## Architecture

- `src/modules/staking.js` — wallet connection, RPC access, transactions, and UI orchestration.
- `src/modules/stake-instructions.js` — tested Solana Stake/System instruction builders.
- `src/modules/stake-utils.js` — pure authority/state/merge validation used by tests.
- `src/modules/rpc-accounts.js` — account discovery queries, parsed-record filtering, and signed validator-info selection.
- `src/modules/rests.js` — Retry-After for every outgoing request of the page and the functions.
- `src/modules/tx-utils.js` — user-facing transaction error messages (by kit error code) and the blockhash a wallet actually signed.
- `src/modules/validator.js` — metrics on the page: cache, error states, numbers and gauges (`gauge.js`).
- `src/modules/validator-stats.js` — metric sources and validation, shared with the relay.
- `netlify/functions/validator-stats.mjs`, `netlify/lib/stats-response.mjs` — `GET /api/validator-stats`: fixed upstream, validated numbers only, CDN cache, last known values during an outage.
- `src/modules/epoch-card.js` — current epoch, its progress and time left.
- `src/glass.css`, `src/style.css` — material and both themes; layout of the home page.
- `public/theme.js`, `public/pages.css` — light/dark switch for every page; styles of the secondary pages.
- `netlify/functions/find-accounts.mjs`, `netlify/lib/find-accounts.mjs` — `POST /api/find-accounts`: same-origin only, two fixed queries, rate limited, never logs the address.
- `netlify.toml` — build command, redirects, CSP, and cache headers.
- `public/sw.js` — same-origin offline shell and asset cache. It answers from the cache first, so a changed logo needs a new `?v=` in every page, or returning visitors see the old one.
- `public/logo.png` — also the icon published on-chain for explorers: keep this exact address.

Free public RPCs differ in what they serve: the endpoint that still answers
`getProgramAccounts` returns raw base64 only and throttles bursts, while the
jsonParsed-capable ones refuse indexed queries. Stake accounts and validator
info are therefore discovered as pubkeys only (zero-length `dataSlice`), then read with `getMultipleAccounts` + `jsonParsed` from
the general endpoints. Discovery goes through `/api/find-accounts`, because
Solana's own public endpoints serve it but refuse browsers; `indexedEndpoints` is
the fallback, and a custom RPC bypasses both. Validator names are shown only from validator-info
records signed by the validator identity.

Stake activation is calculated client-side from the Stake History sysvar using
Anza's official `@anza-xyz/solana-rpc-get-stake-activation` algorithm. Actions
are displayed only when the connected address has the required stake or
withdraw authority. Redelegation is intentionally a two-transaction flow:
deactivate, wait for cooldown, then delegate the same stake account to the
saved target validator.

## Deployment

Netlify builds `main` with the committed `bun.lock` and publishes `dist/`.
Assets are content-hashed and immutable; `sw.js` is always revalidated. After
push, verify the live asset hashes and the response headers before considering
the deployment complete.

Security reports: [support@0node.io](mailto:support@0node.io).
