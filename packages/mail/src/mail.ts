// Transactional email through Resend (the same service TRecon uses).
// RESEND_API_KEY and RESEND_FROM_EMAIL come from the server's .env.
// If no key is set, nothing is sent and the function reports that it was skipped.

const RESEND_API_URL = "https://api.resend.com/emails";

export interface MailResult {
  sent: boolean;
  reason?: string;
}

export async function sendMail(to: string, subject: string, html: string): Promise<MailResult> {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM_EMAIL || "TForge <no-reply@mail.trustline.solutions>";
  if (!apiKey) return { sent: false, reason: "RESEND_API_KEY is not set" };

  const res = await fetch(RESEND_API_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to, subject, html }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { sent: false, reason: `Resend returned ${res.status}: ${body.slice(0, 200)}` };
  }
  return { sent: true };
}
