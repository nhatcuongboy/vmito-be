-- Extra contact numbers of a venue: [{ "number": "...", "label": "..." }].
-- `phone` stays the primary number, so installed app versions are unaffected.
ALTER TABLE "venues" ADD COLUMN "additionalPhones" JSONB NOT NULL DEFAULT '[]';
