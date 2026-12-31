-- Indexes for columns the app filters or joins on that had none.
-- The two sessions(status, scheduled*) ones existed before and were dropped by
-- 20260503075659_sync_schema_changes because schema.prisma did not declare them.
CREATE INDEX IF NOT EXISTS "chat_conversations_participantBId_idx" ON "public"."chat_conversations"("participantBId");
CREATE INDEX IF NOT EXISTS "sessions_status_scheduledStartTime_idx" ON "public"."sessions"("status", "scheduledStartTime");
CREATE INDEX IF NOT EXISTS "sessions_status_scheduledEndTime_idx" ON "public"."sessions"("status", "scheduledEndTime");
CREATE INDEX IF NOT EXISTS "sessions_hostId_idx" ON "public"."sessions"("hostId");
CREATE INDEX IF NOT EXISTS "sessions_venueId_idx" ON "public"."sessions"("venueId");
CREATE INDEX IF NOT EXISTS "players_userId_idx" ON "public"."players"("userId");
CREATE INDEX IF NOT EXISTS "players_createdByUserId_idx" ON "public"."players"("createdByUserId");
CREATE INDEX IF NOT EXISTS "players_currentCourtId_idx" ON "public"."players"("currentCourtId");
CREATE INDEX IF NOT EXISTS "matches_sessionId_idx" ON "public"."matches"("sessionId");
CREATE INDEX IF NOT EXISTS "match_players_playerId_idx" ON "public"."match_players"("playerId");
CREATE INDEX IF NOT EXISTS "category_registrations_tournamentPlayerId_idx" ON "public"."category_registrations"("tournamentPlayerId");
CREATE INDEX IF NOT EXISTS "category_matches_categoryId_idx" ON "public"."category_matches"("categoryId");
CREATE INDEX IF NOT EXISTS "category_matches_groupId_idx" ON "public"."category_matches"("groupId");
CREATE INDEX IF NOT EXISTS "category_matches_courtId_idx" ON "public"."category_matches"("courtId");
CREATE INDEX IF NOT EXISTS "category_match_participants_categoryRegistrationId_idx" ON "public"."category_match_participants"("categoryRegistrationId");
CREATE INDEX IF NOT EXISTS "tournament_players_tournamentId_idx" ON "public"."tournament_players"("tournamentId");
CREATE INDEX IF NOT EXISTS "tournament_players_userId_idx" ON "public"."tournament_players"("userId");
CREATE INDEX IF NOT EXISTS "tournament_pairs_tournamentId_idx" ON "public"."tournament_pairs"("tournamentId");
CREATE INDEX IF NOT EXISTS "tournament_pair_members_playerId_idx" ON "public"."tournament_pair_members"("playerId");
CREATE INDEX IF NOT EXISTS "posts_originalPostId_idx" ON "public"."posts"("originalPostId");
