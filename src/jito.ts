import {
  Connection,
  PublicKey,
  VersionedTransaction,
  TransactionMessage,
  AddressLookupTableAccount,
  SystemProgram,
} from "@solana/web3.js";
import { config } from "./config.js";

// Official Jito tip accounts — a tip transfer must land in one of these for the
// Jito block engine to prioritize the bundle. We pick one at random per trade.
export const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];

/** Decompile a versioned tx, append a SystemProgram tip transfer to a Jito tip account, recompile. */
export async function appendJitoTip(
  connection: Connection,
  tx: VersionedTransaction,
  payer: PublicKey,
  lamports: number
): Promise<VersionedTransaction> {
  const lookups = tx.message.addressTableLookups ?? [];
  const luts: AddressLookupTableAccount[] = [];
  for (const l of lookups) {
    const acc = await connection.getAddressLookupTable(l.accountKey);
    if (acc.value) luts.push(acc.value);
  }
  const msg = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: luts });
  const tipAccount = new PublicKey(
    JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)]
  );
  msg.instructions.push(SystemProgram.transfer({ fromPubkey: payer, toPubkey: tipAccount, lamports }));
  return new VersionedTransaction(msg.compileToV0Message(luts));
}

/** Relay a signed, base64 transaction through the Jito block engine (1-tx bundle). */
export async function sendViaJito(base64Tx: string): Promise<void> {
  const res = await fetch(config.jitoEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "sendTransaction",
      params: [base64Tx, { encoding: "base64" }],
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Jito relay ${res.status}: ${text}`);
  const body = JSON.parse(text) as { error?: { message?: string } };
  if (body.error) throw new Error(`Jito rejected tx: ${body.error.message ?? JSON.stringify(body.error)}`);
}
