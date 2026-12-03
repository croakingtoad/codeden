ALTER TABLE `itsaplan_runs` ADD `failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `itsaplan_runs` ADD `last_error` text;