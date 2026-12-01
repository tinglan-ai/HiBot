-- 0030_turn_journal_skill: persist the skill active when a turn pauses for approval/recovery.
-- active_skill stores the serialized invocation metadata; it is restored with the journal, independent of current grants.
ALTER TABLE turn_journal ADD COLUMN active_skill TEXT;
