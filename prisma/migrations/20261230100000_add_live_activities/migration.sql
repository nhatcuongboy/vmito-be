-- iOS Live Activity for a running session (vmito_app docs/LIVE_ACTIVITY.md).
-- Additive: older apps never send the start token and never create a row.
ALTER TABLE "notification_devices" ADD COLUMN "liveActivityStartToken" TEXT;

CREATE TYPE "LiveActivityStatus" AS ENUM ('STARTING', 'ACTIVE', 'ENDED');

-- "sessionId" has no foreign key on purpose: when a session is deleted the row
-- is still needed to remove the activity from the player's Lock Screen.
CREATE TABLE "live_activities" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "deviceId" TEXT NOT NULL,
  "pushToken" TEXT,
  "status" "LiveActivityStatus" NOT NULL DEFAULT 'ACTIVE',
  "lastPhase" TEXT,
  "lastStateHash" TEXT,
  "lastSentAt" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "endedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "live_activities_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "live_activities_sessionId_deviceId_key" ON "live_activities"("sessionId", "deviceId");
CREATE INDEX "live_activities_status_idx" ON "live_activities"("status");
CREATE INDEX "live_activities_userId_idx" ON "live_activities"("userId");

ALTER TABLE "live_activities" ADD CONSTRAINT "live_activities_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Off until the app side has shipped and been tried on real phones.
INSERT INTO "feature_flags" (
  "id",
  "key",
  "enabled",
  "clientVisible",
  "description",
  "createdAt",
  "updatedAt"
)
VALUES (
  'cfeatureflag0liveactivity01',
  'LIVE_ACTIVITY_ENABLED',
  false,
  true,
  'iOS Live Activity for a running session. Turning it off refuses new activities and ends the running ones within a minute.',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
