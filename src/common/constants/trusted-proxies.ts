/**
 * Peers allowed to tell us the client IP through `X-Forwarded-For`: nginx and
 * the other containers, which reach the app over a private network.
 *
 * Without this Express reports nginx's address for every visitor, so the
 * per-IP rate limits (5 logins a minute, for one) are shared by the whole site.
 * Ranges rather than a hop count: a request that skips nginx comes from a
 * public address, so the header it sends is ignored.
 */
export const TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];
