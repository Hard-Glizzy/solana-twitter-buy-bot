import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

/** Load a Keypair from a base58-encoded secret key (the format `generate-wallet` prints). */
export function loadKeypair(base58Secret: string): Keypair {
  const secret = bs58.decode(base58Secret.trim());
  if (secret.length !== 64) {
    throw new Error(
      `PRIVATE_KEY decoded to ${secret.length} bytes, expected 64. ` +
        `Make sure it is the base58 secret key of your Solana keypair.`
    );
  }
  return Keypair.fromSecretKey(secret);
}
