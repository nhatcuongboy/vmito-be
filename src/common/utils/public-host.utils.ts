import type { Prisma } from '@prisma/client';

/** What anyone may see about the person running a session. */
export const PUBLIC_HOST_SELECT = {
  id: true,
  name: true,
  image: true,
} as const satisfies Prisma.UserSelect;

/**
 * Keeps the `host.email` key in public responses, always empty. Released app
 * versions and the web client know the field, so it stays while the address
 * itself is never loaded.
 */
export const toPublicHost = <THost extends object>(
  host: THost
): THost & { email: string } => ({ ...host, email: '' });
