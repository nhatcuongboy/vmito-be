import type { Prisma } from '@prisma/client';

/** What anyone may see about the person running a tournament. */
export const PUBLIC_HOST_SELECT = {
  id: true,
  name: true,
  image: true,
} as const satisfies Prisma.UserSelect;

/**
 * Keeps the `host.email` key in public responses, always empty. Released app
 * versions and the web client still read it, so the field stays while the
 * address itself is never loaded. Organizers who want to be reachable set
 * `contactEmail` instead.
 */
export const withPublicHost = <THost extends object, T extends { host: THost }>(
  tournament: T
): Omit<T, 'host'> & { host: THost & { email: string } } => ({
  ...tournament,
  host: { ...tournament.host, email: '' },
});
