-- AlterTable
ALTER TABLE "public"."categories" ADD COLUMN     "allowSoloRegistration" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "public"."tournament_draws" ADD COLUMN     "publishedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "public"."tournament_registration_requests" ADD COLUMN     "isSolo" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "tournamentPlayerId" TEXT;

-- CreateIndex
CREATE INDEX "tournament_registration_requests_tournamentPlayerId_idx" ON "public"."tournament_registration_requests"("tournamentPlayerId");

-- AddForeignKey
ALTER TABLE "public"."tournament_registration_requests" ADD CONSTRAINT "tournament_registration_requests_tournamentPlayerId_fkey" FOREIGN KEY ("tournamentPlayerId") REFERENCES "public"."tournament_players"("id") ON DELETE SET NULL ON UPDATE CASCADE;
