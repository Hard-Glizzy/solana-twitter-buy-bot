import { Connection } from "@solana/web3.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll signature status until confirmed, failed, or timed out. */
export async function confirmSignature(
  connection: Connection,
  sig: string,
  timeoutMs = 60_000
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { value } = await connection.getSignatureStatus(sig);
    if (value?.err) throw new Error(`tx ${sig} failed on-chain: ${JSON.stringify(value.err)}`);
    if (value?.confirmationStatus === "confirmed" || value?.confirmationStatus === "finalized") return;
    await sleep(2000);
  }
  throw new Error(`confirmation timed out for ${sig} (it may still land — check Solscan)`);
}
