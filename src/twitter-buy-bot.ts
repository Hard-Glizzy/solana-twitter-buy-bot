// twitter-buy-bot.ts — Generalized "watch an X/Twitter account, buy on a trigger, sell on a timer" bot.
//
// It watches one X account and, on a NEW ORIGINAL tweet that either (a) contains a configured phrase
// in its text, or (b) has an attached IMAGE containing that phrase (optionally read by Claude vision),
// buys a FIXED token mint with the WHOLE wallet, then sells 100% of the position after a fixed time.
//
// Everything is configured via environment variables (see .env.example) — the target account, phrase,
// token mint, hold time, etc. There are NO hardcoded accounts, tokens, or secrets.
//
// Safety by design:
//   - ORIGINAL tweets only (no retweets / replies / quote-tweets)
//   - baselines the latest tweet at startup — never fires on a pre-existing tweet
//   - buys exactly once (persisted flag survives restarts)
//   - DRY_RUN defaults to TRUE — you must explicitly set BOT_DRY_RUN=false to spend real funds
//   - fixed mint only; a time-based 100% exit sells the whole position after BOT_MAX_HOLD_SEC
//
// This is a shell / reference implementation. Trading crypto is risky and this can lose the entire
// wallet balance. Use at your own risk. No warranty. Not financial advice.
import { Connection, PublicKey } from "@solana/web3.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import { loadKeypair } from "./wallet.js";
import { getQuote, getSellQuote, executeSwap } from "./jupiter.js";
import { sendEmail } from "./notify.js";

const MINT = (process.env.BOT_TARGET_MINT ?? "").trim();
const BEARER = (process.env.X_BEARER_TOKEN ?? "").trim();
const HANDLE = (process.env.BOT_HANDLE ?? "").trim().replace(/^@/, "");
const PHRASE_DISPLAY = (process.env.BOT_PHRASE ?? "").trim();
const RESERVE_SOL = Number(process.env.BOT_RESERVE_SOL ?? "0.05"); // held back on top of the Jito tip
const POLL_SEC = Number(process.env.BOT_POLL_SEC ?? "15");
// Comma-separated whole-word/phrase patterns to match in tweet text. Defaults to BOT_PHRASE.
const PATTERNS = (process.env.BOT_PATTERNS ?? PHRASE_DISPLAY)
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
// Sell the ENTIRE position this long after the buy, at ANY price.
const MAX_HOLD_SEC = Number(process.env.BOT_MAX_HOLD_SEC ?? "1200"); // 20 min
// Vision: also read attached images for the phrase via Claude. Needs ANTHROPIC_API_KEY. Off by default.
const VISION_ENABLED = (process.env.BOT_VISION ?? "false").toLowerCase() === "true";
const VISION_MODEL = (process.env.BOT_VISION_MODEL ?? "claude-sonnet-4-5").trim();
const STATE_PATH = (process.env.BOT_STATE_PATH ?? "data/bot.json").trim();
// DRY_RUN (default TRUE): do everything (detect -> email) EXCEPT the real swap. Set false to go live.
const DRY_RUN = (process.env.BOT_DRY_RUN ?? "true").toLowerCase() !== "false";
const MAX_BUY_ATTEMPTS = 6;
const MAX_SELL_ATTEMPTS = 6; // give-up cap on failed sells — NEVER retry a sell forever (fee-drain guard)

if (!MINT || !BEARER || !HANDLE || !PATTERNS.length) {
  console.error(
    "FATAL: set BOT_TARGET_MINT, BOT_HANDLE, BOT_PHRASE (or BOT_PATTERNS), and X_BEARER_TOKEN in .env"
  );
  process.exit(1);
}
const anthropic = new Anthropic({ apiKey: (process.env.ANTHROPIC_API_KEY ?? "").trim() });

interface State {
  userId?: string;
  handle?: string;
  lastSeenId?: string;
  baselined?: boolean;
  triggeredTweetId?: string;
  buyAttempts?: number;
  bought?: boolean;
  sig?: string;
  gaveUp?: boolean;
  boughtAtMs?: number;
  sellAttempts?: number;
  fullySold?: boolean;
}

const loadState = (): State => {
  try { return existsSync(STATE_PATH) ? JSON.parse(readFileSync(STATE_PATH, "utf8")) : {}; }
  catch { return {}; }
};
const saveState = (s: State): void => {
  try { mkdirSync("data", { recursive: true }); } catch { /* ignore */ }
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
};

const norm = (t: string): string => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
// whole-phrase match: the normalized phrase must appear space-bounded in the normalized text.
const matchPhrase = (text: string): string | null => {
  const n = ` ${norm(text)} `;
  for (const p of PATTERNS) {
    const pn = norm(p);
    if (pn && n.includes(` ${pn} `)) return p;
  }
  return null;
};

async function xGet(url: string): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${BEARER}` } });
  if (!res.ok) throw new Error(`X ${res.status}: ${(await res.text().catch(() => "")).slice(0, 160)}`);
  return res.json();
}

async function resolveUserId(username: string): Promise<string> {
  const d = await xGet(`https://api.twitter.com/2/users/by/username/${username}`);
  return String(d.data.id);
}

interface Tweet { id: string; text: string; imageUrls: string[] }

// New original tweets (oldest-first) with any attached image URLs. Excludes retweets+replies, and
// drops quote-tweets (referenced_tweets present) so only pure originals remain.
async function fetchNew(userId: string, sinceId?: string): Promise<Tweet[]> {
  const p = new URLSearchParams({
    max_results: "10", exclude: "retweets,replies",
    "tweet.fields": "referenced_tweets,attachments",
    expansions: "attachments.media_keys",
    "media.fields": "url,preview_image_url,type",
  });
  if (sinceId) p.set("since_id", sinceId);
  const d = await xGet(`https://api.twitter.com/2/users/${userId}/tweets?${p.toString()}`);
  const arr = (d.data ?? []) as any[];
  const media = new Map<string, string>(); // media_key -> best image url
  for (const m of (d.includes?.media ?? []) as any[]) {
    const url = m.type === "photo" ? m.url : m.preview_image_url; // video/gif -> preview frame
    if (url) media.set(String(m.media_key), String(url));
  }
  const out = arr
    .filter((t) => !((t.referenced_tweets ?? []).length)) // originals only
    .map((t) => {
      const keys = (t.attachments?.media_keys ?? []) as any[];
      const imageUrls = keys.map((k) => media.get(String(k))).filter((u): u is string => !!u);
      return { id: String(t.id), text: String(t.text ?? ""), imageUrls };
    });
  out.reverse(); // API newest-first; process oldest-first
  return out;
}

// Download an image as base64 for the vision API (more reliable than passing a URL source).
const SUPPORTED_IMG = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
async function fetchImageB64(url: string): Promise<{ media_type: string; data: string } | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return null;
    const media_type = (res.headers.get("content-type") ?? "image/jpeg").split(";")[0].trim();
    if (!SUPPORTED_IMG.has(media_type)) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 5 * 1024 * 1024) return null; // API caps base64 images ~5MB
    return { media_type, data: buf.toString("base64") };
  } catch { return null; }
}

// Ask Claude whether an image contains the phrase. Strict: exact phrase, one-word answer.
async function imageContainsPhrase(imageUrl: string): Promise<boolean> {
  try {
    const img = await fetchImageB64(imageUrl);
    if (!img) { console.error(`vision: could not fetch/handle ${imageUrl.slice(0, 64)}`); return false; }
    const resp = await anthropic.messages.create({
      model: VISION_MODEL,
      max_tokens: 16,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: img.media_type as any, data: img.data } },
          { type: "text", text: `Look at this image. Does the text "${PHRASE_DISPLAY}" appear in it (case-insensitive; ignore surrounding words, fonts, or styling)? Answer with exactly one word: YES or NO.` },
        ],
      }],
    });
    const txt = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ").trim();
    const yes = /\byes\b/i.test(txt);
    console.log(`vision "${PHRASE_DISPLAY}"? ${imageUrl.slice(0, 64)} -> ${txt || "(empty)"}${yes ? " match" : ""}`);
    return yes;
  } catch (e: any) {
    console.error(`vision error on ${imageUrl.slice(0, 64)}: ${e.message ?? e}`);
    return false; // never buy on an errored vision check
  }
}

// Does this tweet trigger? Text first (cheap, deterministic), then image OCR via Claude (if enabled).
async function tweetTrigger(t: Tweet): Promise<string | null> {
  const hit = matchPhrase(t.text);
  if (hit) return `text matched "${hit}"`;
  if (VISION_ENABLED && t.imageUrls.length) {
    for (const url of t.imageUrls) {
      if (await imageContainsPhrase(url)) return `image contains "${PHRASE_DISPLAY}"`;
    }
  }
  return null;
}

async function buyAllIn(connection: Connection, wallet: ReturnType<typeof loadKeypair>): Promise<string> {
  const balSol = (await connection.getBalance(wallet.publicKey)) / 1e9;
  const tip = config.jitoTipLamports / 1e9;
  const spend = Math.floor((balSol - tip - RESERVE_SOL) * 1e6) / 1e6;
  if (spend <= 0) throw new Error(`wallet too low: ${balSol} SOL vs reserve ${(tip + RESERVE_SOL).toFixed(4)}`);
  if (DRY_RUN) { console.log(`DRY_RUN — would ALL-IN buy ${spend} SOL of ${MINT} (no swap sent)`); return "DRY_RUN"; }
  console.log(`balance ${balSol} SOL -> ALL-IN buy ${spend} SOL of ${MINT}`);
  const quote = await getQuote(MINT, spend);
  return executeSwap(connection, wallet, quote);
}

async function tokenBalanceRaw(connection: Connection, owner: PublicKey, mint: string): Promise<bigint> {
  const res = await connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint) });
  let total = 0n;
  for (const a of res.value) total += BigInt(a.account.data.parsed.info.tokenAmount.amount);
  return total;
}

// Time exit: BOT_MAX_HOLD_SEC after the buy, sell the ENTIRE position at any price.
// Drain-resistant: (1) a failed BALANCE READ is not treated as a sell — we retry, never sell blind;
// (2) a 0 balance (e.g. you sold manually) is NEVER turned into a swap — a "sell zero" tx fails on-chain
// yet still burns a fee; (3) if the swap itself keeps failing (illiquid token), we GIVE UP after
// MAX_SELL_ATTEMPTS instead of retrying forever and bleeding fees.
async function manageSells(connection: Connection, wallet: ReturnType<typeof loadKeypair>, state: State): Promise<void> {
  if (!state.boughtAtMs || state.fullySold) return;
  if (Date.now() - state.boughtAtMs < MAX_HOLD_SEC * 1000) return;
  let bal: bigint;
  try { bal = await tokenBalanceRaw(connection, wallet.publicKey, MINT); }
  catch (e: any) { console.error(`balance read failed (will retry, not a sell attempt): ${e.message ?? e}`); return; }
  if (bal <= 0n) { state.fullySold = true; saveState(state); return; } // nothing to sell -> never a 0-amount swap
  if (DRY_RUN) { console.log(`DRY_RUN — would sell ${bal} raw (no swap)`); state.fullySold = true; saveState(state); return; }
  try {
    console.log(`${(MAX_HOLD_SEC / 60).toFixed(0)}min exit — selling ENTIRE position (${bal} raw), any price`);
    const quote = await getSellQuote(MINT, bal.toString());
    const sig = await executeSwap(connection, wallet, quote);
    state.fullySold = true; saveState(state);
    console.log(`SOLD ALL — https://solscan.io/tx/${sig}`);
    await sendEmail(`SELL ALL (${(MAX_HOLD_SEC / 60).toFixed(0)}min)`,
      `Sold the entire position ${(MAX_HOLD_SEC / 60).toFixed(0)} min after buy.\nhttps://solscan.io/tx/${sig}`).catch(() => {});
  } catch (e: any) {
    state.sellAttempts = (state.sellAttempts ?? 0) + 1; saveState(state);
    console.error(`sell failed (attempt ${state.sellAttempts}/${MAX_SELL_ATTEMPTS}): ${e.message ?? e}`);
    if (state.sellAttempts === 1) await sendEmail("SELL FAILED — retrying", String(e.message ?? e)).catch(() => {});
    if (state.sellAttempts >= MAX_SELL_ATTEMPTS) {
      state.fullySold = true; saveState(state); // GIVE UP — stop retrying so we can't bleed fees
      await sendEmail("SELL GAVE UP",
        `After ${MAX_SELL_ATTEMPTS} failed attempts (illiquid, or already sold manually?). No more retries — check the position by hand.`).catch(() => {});
    }
  }
}

async function main(): Promise<void> {
  const wallet = loadKeypair(config.privateKey);
  const connection = new Connection(config.rpcUrl, "confirmed");
  const state = loadState();
  if (!state.userId || state.handle !== HANDLE) {
    state.userId = await resolveUserId(HANDLE);
    state.handle = HANDLE;
    state.baselined = false; state.lastSeenId = undefined;
    saveState(state);
    console.log(`resolved @${HANDLE} -> userId ${state.userId}`);
  }

  if (process.env.BOT_VERIFY === "1") {
    console.log("=== VERIFY MODE (no buy) ===");
    const recent = await fetchNew(state.userId!);
    console.log(`recent originals: ${recent.length}`,
      recent.slice(-3).map((t) => `[img:${t.imageUrls.length}] ${t.text.slice(0, 40)}`));
    console.log(`match test:`, matchPhrase(`... ${PHRASE_DISPLAY} ...`));
    const withImg = recent.find((t) => t.imageUrls.length);
    if (VISION_ENABLED && withImg) {
      console.log(`vision self-test on a real attached image...`);
      await imageContainsPhrase(withImg.imageUrls[0]);
    } else console.log(`vision: ${VISION_ENABLED ? "enabled (no recent image to test)" : "disabled"}`);
    const balSol = (await connection.getBalance(wallet.publicKey)) / 1e9;
    const spend = Math.floor((balSol - config.jitoTipLamports / 1e9 - RESERVE_SOL) * 1e6) / 1e6;
    console.log(`wallet ${wallet.publicKey.toBase58()} balance ${balSol} SOL -> would ALL-IN ${spend} SOL`);
    const q = await getQuote(MINT, Math.min(0.05, Math.max(0.01, spend)));
    console.log("Jupiter quote OK — out:", q.outAmount, "impact:", q.priceImpactPct);
    console.log("=== VERIFY DONE — nothing bought ===");
    return;
  }

  console.log(`up | @${HANDLE} | target=${MINT} | wallet=${wallet.publicKey.toBase58()} | ` +
    `ALL-IN on text${VISION_ENABLED ? " OR image" : ""} "${PHRASE_DISPLAY}" | vision=${VISION_ENABLED ? VISION_MODEL : "off"} | ` +
    `sell-all @${(MAX_HOLD_SEC / 60).toFixed(0)}min | reserve=${RESERVE_SOL}+tip | poll=${POLL_SEC}s${DRY_RUN ? " | DRY_RUN" : ""}`);
  if (state.bought) console.log(`already bought (sig ${state.sig}) — ${state.fullySold ? "sold, idle" : "holding, exit pending"}`);
  if (state.gaveUp) console.log(`previously gave up on the buy — idle (reset state to retry)`);

  for (;;) {
    try {
      if (state.bought && !state.fullySold) {
        await manageSells(connection, wallet, state);
      } else if (!state.bought && !state.gaveUp) {
        if (!state.baselined) {
          const latest = await fetchNew(state.userId!);
          state.lastSeenId = latest.length ? latest[latest.length - 1].id : state.lastSeenId;
          state.baselined = true; saveState(state);
          console.log(`baseline @ tweet ${state.lastSeenId ?? "(none)"} — only NEWER originals can trigger`);
        } else {
          const fresh = await fetchNew(state.userId!, state.lastSeenId);
          for (const t of fresh) {
            state.lastSeenId = t.id;
            if (!state.triggeredTweetId) {
              const reason = await tweetTrigger(t);
              if (reason) {
                state.triggeredTweetId = t.id; state.buyAttempts = 0; saveState(state);
                console.log(`TRIGGER tweet ${t.id} — ${reason}: ${t.text.slice(0, 120)}`);
                // fire-and-forget — the BUY must never wait on email
                void sendEmail(`TRIGGER — buying now${DRY_RUN ? " [DRY RUN — NOT REAL]" : ""}`,
                  `${DRY_RUN ? "*** DRY RUN — TEST, no money spent ***\n\n" : ""}` +
                  `${reason} in @${HANDLE}:\n\n${t.text}\n\nhttps://x.com/${HANDLE}/status/${t.id}`).catch(() => {});
              }
            }
          }
          saveState(state);

          if (state.triggeredTweetId && !state.bought && !state.gaveUp) {
            try {
              const sig = await buyAllIn(connection, wallet);
              state.bought = true; state.sig = sig; state.boughtAtMs = Date.now(); saveState(state);
              console.log(`BOUGHT — ${DRY_RUN ? "(DRY_RUN)" : `https://solscan.io/tx/${sig}`}`);
              await sendEmail(`BUY DONE${DRY_RUN ? " [DRY RUN — NO REAL BUY]" : ""}`,
                DRY_RUN
                  ? `*** DRY RUN — TEST ONLY, nothing was bought ***\nWould have bought ${MINT} all-in.`
                  : `Bought ${MINT} all-in.\nhttps://solscan.io/tx/${sig}\nWill sell 100% in ${(MAX_HOLD_SEC / 60).toFixed(0)} min.`).catch(() => {});
            } catch (e: any) {
              state.buyAttempts = (state.buyAttempts ?? 0) + 1; saveState(state);
              console.error(`buy failed (attempt ${state.buyAttempts}/${MAX_BUY_ATTEMPTS}): ${e.message ?? e}`);
              if (state.buyAttempts === 1)
                await sendEmail(`BUY FAILED — retrying${DRY_RUN ? " [DRY RUN]" : ""}`, String(e.message ?? e)).catch(() => {});
              if (state.buyAttempts >= MAX_BUY_ATTEMPTS) {
                state.gaveUp = true; saveState(state);
                await sendEmail("BUY GAVE UP",
                  `Gave up after ${MAX_BUY_ATTEMPTS} attempts. Wallet NOT spent. Last error: ${e.message ?? e}`).catch(() => {});
              }
            }
          }
        }
      }
    } catch (e: any) {
      console.error(`cycle error: ${e.message ?? e}`);
    }
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

main().catch((e) => { console.error("fatal:", e); process.exit(1); });
