import { createClient } from "@supabase/supabase-js";
import { isAccountOutage } from "./_shared/account-outage.mjs";

const RESET_WINDOW_SECONDS = 60 * 60;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// A normal login must not be enough to change a password, or a stolen session
// would become a stolen account. Only a session opened from an emailed link counts.
// The caller checks the signature first by asking Supabase who the token belongs to.
function openedFromEmail(accessToken) {
  try {
    const claims = JSON.parse(Buffer.from(String(accessToken).split(".")[1], "base64url").toString());
    const oldest = Date.now() / 1000 - RESET_WINDOW_SECONDS;
    return (claims.amr || []).some((entry) => ["recovery", "otp"].includes(entry.method) && entry.timestamp >= oldest);
  } catch {
    return false;
  }
}

// { email } sends the reset link. { access_token, password } sets the new password.
export default async function authReset(request) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const input = await request.json().catch(() => ({}));
    const url = Netlify.env.get("SUPABASE_URL");
    const serviceKey = Netlify.env.get("SUPABASE_SERVICE_KEY");
    const siteUrl = Netlify.env.get("SITE_URL") || "https://overadp.com";
    if (!url || !serviceKey) return json({ error: "Password reset is temporarily unavailable" }, 503);
    const supabase = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    if (input?.access_token) {
      const password = String(input.password || "");
      if (password.length < 6) return json({ error: "Password must be at least 6 characters" }, 400);
      const { data: { user }, error: userError } = await supabase.auth.getUser(input.access_token);
      if (isAccountOutage(userError)) return json({ error: "Password reset is temporarily unavailable" }, 503);
      if (userError || !user || !openedFromEmail(input.access_token)) {
        return json({ error: "That link has expired. Ask for a new one.", code: "link_expired" }, 401);
      }
      const { error } = await supabase.auth.admin.updateUserById(user.id, { password });
      if (error) {
        if (isAccountOutage(error)) return json({ error: "Password reset is temporarily unavailable" }, 503);
        return json({ error: "Choose a stronger password." }, 400);
      }
      // Changing a password can end every open session, so the page logs in again.
      return json({ email: user.email });
    }

    const email = String(input?.email || "").trim().toLowerCase();
    if (!email) return json({ error: "Email required" }, 400);
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${siteUrl}/draft/` });
    if (error) {
      // Supabase only emails the project's own team until custom SMTP is set up.
      console.error("Password reset email failed", { status: error.status, code: error.code, message: error.message });
      return json({ error: "The reset email could not be sent", code: "email_failed" }, error.status === 429 ? 429 : 503);
    }
    return json({ sent: true });
  } catch (error) {
    console.error("Password reset error", error);
    return json({ error: "Password reset is temporarily unavailable" }, 500);
  }
}
