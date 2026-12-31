-- CreateEnum
CREATE TYPE "public"."TournamentDrawType" AS ENUM ('PAIR', 'GROUP', 'BRACKET', 'COURT');

-- CreateEnum
CREATE TYPE "public"."TournamentDrawStatus" AS ENUM ('DRAFT', 'APPLIED');

-- AlterTable
ALTER TABLE "public"."tournaments" ADD COLUMN     "randomCourts" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "public"."tournament_draws" (
    "id" TEXT NOT NULL,
    "tournamentId" TEXT NOT NULL,
    "categoryId" TEXT,
    "type" "public"."TournamentDrawType" NOT NULL,
    "status" "public"."TournamentDrawStatus" NOT NULL DEFAULT 'DRAFT',
    "config" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMP(3),

    CONSTRAINT "tournament_draws_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tournament_draws_categoryId_type_status_idx" ON "public"."tournament_draws"("categoryId", "type", "status");

-- CreateIndex
CREATE INDEX "tournament_draws_tournamentId_idx" ON "public"."tournament_draws"("tournamentId");

-- AddForeignKey
ALTER TABLE "public"."tournament_draws" ADD CONSTRAINT "tournament_draws_tournamentId_fkey" FOREIGN KEY ("tournamentId") REFERENCES "public"."tournaments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."tournament_draws" ADD CONSTRAINT "tournament_draws_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "public"."categories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."tournament_draws" ADD CONSTRAINT "tournament_draws_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "public"."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

