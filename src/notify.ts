// Optional email notifications via the Resend HTTP API (https://resend.com).
// Fully optional: if RESEND_API_KEY / NOTIFY_EMAIL are unset, sendEmail() is a no-op.
// Uses HTTP (port 443), so it works on hosts where outbound SMTP is blocked.

let warned = false;

/** True if email is configured (used only to mention it in the startup banner). */
export function emailConfigured(): boolean {
  return Boolean((process.env.RESEND_API_KEY ?? "").trim() && (process.env.NOTIFY_EMAIL ?? "").trim());
}

/** Send a plain-text email. No-ops (and warns once) if not configured. Never throws. */
export async function sendEmail(subject: string, body: string): Promise<boolean> {
  const key = (process.env.RESEND_API_KEY ?? "").trim();
  const to = (process.env.NOTIFY_EMAIL ?? "").trim();
  if (!key || !to) {
    if (!warned) {
      console.log("   email not configured (set RESEND_API_KEY + NOTIFY_EMAIL) — skipping notifications.");
      warned = true;
    }
    return false;
  }
  try {
    const from = (process.env.RESEND_FROM ?? "onboarding@resend.dev").trim();
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, subject, text: body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) return true;
    console.error("   email send failed:", res.status, (await res.text().catch(() => "")).slice(0, 200));
    return false;
  } catch (err) {
    console.error("   email error:", (err as Error).message);
    return false;
  }
}
