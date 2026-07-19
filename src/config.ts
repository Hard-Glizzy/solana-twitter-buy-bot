import "dotenv/config";
import { WSOL_MINT } from "./constants.js";

/** Required env var — throws a clear error if missing. */
function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name} (copy .env.example to .env and fill it in)`);
  return v;
}

/** Numeric env var with a default. */
function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be a number, got "${v}"`);
  return n;
}

/**
 * Minimal shared config for the swap engine. Everything comes from the environment
 * (see .env.example) — there are no secrets or hardcoded wallets in this file.
 */
export const config = {
  // base58 secret key of the trading wallet
  privateKey: req("PRIVATE_KEY"),
  // Solana RPC endpoint (a paid RPC is strongly recommended for reliable sends)
  rpcUrl: (process.env.RPC_URL ?? "https://api.mainnet-beta.solana.com").trim(),

  // Spend SOL as the input mint (9 decimals).
  inputMint: WSOL_MINT,
  inputDecimals: 9,
  // Default quote size (UI units). All-in buys pass an explicit amount, so this only
  // backs the small VERIFY-mode quote.
  fixedTradeAmount: num("FIXED_TRADE_AMOUNT", 0.05),

  slippageBps: num("SLIPPAGE_BPS", 150),
  // Compute-unit priority fee. "auto" lets Jupiter decide, or set a lamport cap.
  priorityFeeLamports: (process.env.PRIORITY_FEE_LAMPORTS ?? "auto").trim(),

  // Jito tip in lamports. > 0 submits via the Jito block engine (the tip buys earlier
  // inclusion). 0 = send through the normal RPC, no tip.
  jitoTipLamports: num("JITO_TIP_LAMPORTS", 0),
  jitoEndpoint:
    (process.env.JITO_ENDPOINT ?? "").trim() ||
    "https://mainnet.block-engine.jito.wtf/api/v1/transactions",
};

export type Config = typeof config;
