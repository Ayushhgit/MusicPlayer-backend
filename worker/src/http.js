/** An error whose message is safe to show in the app. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Fetch JSON from another service, giving up after `timeout` ms. */
export async function getJson(url, { timeout = 10000, ...options } = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) {
    await response.body?.cancel();
    const error = new Error(`${new URL(url).hostname} returned ${response.status}`);
    error.status = response.status;
    error.retryAfter = Number(response.headers.get("retry-after")) || 0; // seconds
    throw error;
  }
  return response.json();
}
