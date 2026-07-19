import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { config } from "./config.js";
import { confirmSignature } from "./confirm.js";
import { appendJitoTip, sendViaJito } from "./jito.js";
import { WSOL_MINT } from "./constants.js";

const QUOTE_API = "https://lite-api.jup.ag/swap/v1/quote";
const SWAP_API = "https://lite-api.jup.ag/swap/v1/swap";

interface QuoteResponse {
  inAmount: string;
  outAmount: string;
  priceImpactPct: string;
  [k: string]: unknown;
}

/** Get a Jupiter quote to BUY `outputMint`, spending `amountUi` of SOL (UI units). */
export async function getQuote(outputMint: string, amountUi?: number): Promise<QuoteResponse> {
  const amount = Math.round((amountUi ?? config.fixedTradeAmount) * 10 ** config.inputDecimals);
  const params = new URLSearchParams({
    inputMint: config.inputMint,
    outputMint,
    amount: String(amount),
    slippageBps: String(config.slippageBps),
    restrictIntermediateTokens: "true",
  });
  const res = await fetch(`${QUOTE_API}?${params}`);
  if (!res.ok) throw new Error(`Jupiter quote ${res.status}: ${await res.text().catch(() => "")}`);
  return (await res.json()) as QuoteResponse;
}

/** Get a Jupiter quote to SELL `amountRaw` (base units) of `inputMint` for SOL. */
export async function getSellQuote(inputMint: string, amountRaw: string): Promise<QuoteResponse> {
  const params = new URLSearchParams({
    inputMint,
    outputMint: WSOL_MINT,
    amount: amountRaw,
    slippageBps: String(config.slippageBps),
    restrictIntermediateTokens: "true",
  });
  const res = await fetch(`${QUOTE_API}?${params}`);
  if (!res.ok) throw new Error(`Jupiter sell quote ${res.status}: ${await res.text().catch(() => "")}`);
  return (await res.json()) as QuoteResponse;
}

/** The compute-unit priority fee Jupiter should bake in (separate from the Jito tip). */
function priorityFeeConfig(): unknown {
  const pf = config.priorityFeeLamports;
  if (pf === "auto") return "auto";
  return {
    priorityLevelWithMaxLamports: {
      maxLamports: Number(pf),
      priorityLevel: "veryHigh",
      global: false,
    },
  };
}

/** Build, sign, send, and confirm the swap. Returns the tx signature. */
export async function executeSwap(
  connection: Connection,
  wallet: Keypair,
  quote: QuoteResponse
): Promise<string> {
  const res = await fetch(SWAP_API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey: wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: priorityFeeConfig(),
    }),
  });
  if (!res.ok) throw new Error(`Jupiter swap ${res.status}: ${await res.text().catch(() => "")}`);
  const { swapTransaction } = (await res.json()) as { swapTransaction: string };

  let tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
  const useJito = config.jitoTipLamports > 0;

  // Add the Jito tip as an extra instruction, then relay through the Jito block engine.
  if (useJito) {
    tx = await appendJitoTip(connection, tx, wallet.publicKey, config.jitoTipLamports);
  }

  tx.sign([wallet]);
  const raw = tx.serialize();
  const sig = bs58.encode(tx.signatures[0]);

  if (useJito) {
    await sendViaJito(Buffer.from(raw).toString("base64"));
  } else {
    await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
  }

  await confirmSignature(connection, sig);
  return sig;
}
