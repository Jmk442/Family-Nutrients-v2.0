// Basic request limiting for the paid AI endpoint.
//
// Counts live in this server instance's memory. On Vercel several instances can
// run at once and each restart clears the counts, so this slows abuse but is not
// a hard spending cap. Pair it with a spend limit on the AI account.

const WINDOW_MS = 10 * 60 * 1000;
const PER_CLIENT = 5;
const PER_INSTANCE = 40;
const MAX_CLIENTS = 5000;

const clients = new Map<string, number[]>();
let instance: number[] = [];

export type LimitResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export function checkRateLimit(clientKey: string, now = Date.now()): LimitResult {
  const recent = (times: number[]) => times.filter((t) => now - t < WINDOW_MS);
  instance = recent(instance);
  const mine = recent(clients.get(clientKey) ?? []);

  const full = mine.length >= PER_CLIENT ? mine : instance.length >= PER_INSTANCE ? instance : null;
  if (full) {
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((full[0] + WINDOW_MS - now) / 1000)) };
  }

  if (clients.size >= MAX_CLIENTS) {
    for (const [key, times] of clients) if (recent(times).length === 0) clients.delete(key);
    if (clients.size >= MAX_CLIENTS) clients.clear();
  }
  mine.push(now);
  instance.push(now);
  clients.set(clientKey, mine);
  return { allowed: true };
}

export function resetRateLimit(): void {
  clients.clear();
  instance = [];
}
