# solana-twitter-buy-bot

A small, self-contained **shell** for a common Solana trading pattern:

> Watch one X (Twitter) account → when it posts a tweet containing a configured phrase
> (in **text**, or optionally in an **image** read by Claude vision) → buy a fixed token
> **all-in** via Jupiter → **sell 100%** on a timer.

It's a generalized reference implementation — the account, phrase, token, hold time, and sizing
are all set via environment variables. There are **no hardcoded accounts, tokens, wallets, or
secrets** in the code.

> ⚠️ **This trades real money and can lose your entire wallet balance.** It is provided as-is,
> with no warranty, and is **not financial advice**. Use a throwaway wallet, start in dry-run,
> and understand the code before you run it live.

## How it works

1. Resolves the target X handle and **baselines** the latest tweet at startup, so it never fires
   on a pre-existing post.
2. Polls for **new original tweets only** (no retweets / replies / quote-tweets).
3. On the first tweet whose text matches the phrase — or, if `BOT_VISION=true`, whose attached
   image contains the phrase — it buys the configured mint with the **whole wallet** (minus a small
   reserve + optional Jito tip).
4. Exactly once. A persisted state file (`data/bot.json`) survives restarts.
5. `BOT_MAX_HOLD_SEC` after the buy, it sells **100%** of the position at any price.

## Setup

```bash
npm install
cp .env.example .env    # then fill it in
```

Fill in `.env`:

- `PRIVATE_KEY` — base58 secret key of a **throwaway** trading wallet.
- `RPC_URL` — a Solana RPC (a paid one is strongly recommended for reliable sends).
- `X_BEARER_TOKEN` — from an X API app with read access.
- `BOT_HANDLE`, `BOT_PHRASE`, `BOT_TARGET_MINT` — what to watch and buy.

See `.env.example` for the full list (hold time, slippage, Jito tip, email alerts, vision, etc.).

## Running

```bash
# Read-only sanity check: resolves the account, tests the matcher + a Jupiter quote, buys nothing.
npm run verify

# Dry run (default): detects triggers and emails, but sends NO swap. BOT_DRY_RUN=true.
npm start

# Go live: set BOT_DRY_RUN=false in .env, then:
npm start
```

**`BOT_DRY_RUN` defaults to `true`.** You must explicitly set it to `false` to spend real funds.

## Optional: image triggers (Claude vision)

If the phrase is sometimes posted as an image instead of text, set `BOT_VISION=true` and provide
`ANTHROPIC_API_KEY`. Each new tweet's images are checked with a vision-capable Claude model
(`BOT_VISION_MODEL`) for the exact phrase before triggering.

## Optional: email alerts

Set `RESEND_API_KEY` + `NOTIFY_EMAIL` to get an email on each trigger / buy / sell (via the
[Resend](https://resend.com) HTTP API). Leave them blank to disable.

## Project layout

```
src/
  twitter-buy-bot.ts   the bot (watch → trigger → all-in buy → timed sell)
  config.ts            env-driven config (no secrets in the file)
  wallet.ts            load a Keypair from a base58 secret key
  jupiter.ts           Jupiter quote + swap execution
  jito.ts              optional Jito tip + block-engine relay
  confirm.ts           poll a signature to confirmation
  notify.ts            optional Resend email notifications
  constants.ts         well-known mint addresses
```

## License

MIT — see [LICENSE](./LICENSE).
