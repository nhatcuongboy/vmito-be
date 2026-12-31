-- On its own: Postgres cannot use a new enum value in the transaction that adds it.
ALTER TYPE "public"."SportType" ADD VALUE IF NOT EXISTS 'TENNIS';
