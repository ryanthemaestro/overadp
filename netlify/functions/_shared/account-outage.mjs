// Supabase answers a bad or expired login with a 4xx status. Anything else (no
// status, 5xx, rate limits) means it is down, paused or busy. Reporting that as an
// expired login would lock a paying customer out in the middle of a draft.
export function isAccountOutage(error) {
  if (!error) return false;
  const status = Number(error.status);
  return !(status >= 400 && status < 500 && status !== 429);
}
