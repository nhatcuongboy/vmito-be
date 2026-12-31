-- Per-sport levels. users.level stays the general (badminton) level.
CREATE TABLE "public"."user_sport_levels" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "sport" "public"."SportType" NOT NULL,
    "level" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_sport_levels_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "user_sport_levels_userId_sport_key" ON "public"."user_sport_levels"("userId", "sport");

ALTER TABLE "public"."user_sport_levels" ADD CONSTRAINT "user_sport_levels_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Sport of a single court at a multi-sport venue (null = any sport the venue offers).
ALTER TABLE "public"."venue_courts" ADD COLUMN "sportType" "public"."SportType";

-- Sports a club plays, backfilled from the sessions it has run.
ALTER TABLE "public"."clubs" ADD COLUMN "sportTypes" "public"."SportType"[] DEFAULT ARRAY[]::"public"."SportType"[];

UPDATE "public"."clubs" c
SET "sportTypes" = played.sports
FROM (
  SELECT "clubId", array_agg(DISTINCT "sportType") AS sports
  FROM "public"."sessions"
  WHERE "clubId" IS NOT NULL
  GROUP BY "clubId"
) played
WHERE played."clubId" = c."id";

CREATE INDEX "clubs_sportTypes_idx" ON "public"."clubs" USING GIN ("sportTypes");

-- Off by default: app versions released before tennis cannot parse a TENNIS
-- session and fail the whole list. Turn it on once app_update_policies
-- requires a version that can.
INSERT INTO "public"."feature_flags" ("id", "key", "enabled", "description", "createdAt", "updatedAt")
VALUES (
  'cfeatureflag0tennissport1',
  'TENNIS_ENABLED',
  false,
  'Allows creating tennis sessions, classes, court passes and tournaments, and shows tennis in the sport pickers. Only enable once the minimum app version (app_update_policies) can read the TENNIS sport.',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
