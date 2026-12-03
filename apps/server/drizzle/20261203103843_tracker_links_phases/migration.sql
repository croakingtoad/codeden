CREATE TABLE `tracker_links` (
	`project_id` text NOT NULL,
	`from_key` text NOT NULL,
	`to_key` text NOT NULL,
	`kind` text NOT NULL,
	CONSTRAINT `tracker_links_pk` PRIMARY KEY(`project_id`, `from_key`, `to_key`, `kind`)
);
--> statement-breakpoint
CREATE TABLE `tracker_phases` (
	`project_id` text NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`starts_at` text,
	`ends_at` text,
	`synced_at` text NOT NULL,
	CONSTRAINT `tracker_phases_pk` PRIMARY KEY(`project_id`, `id`)
);
--> statement-breakpoint
CREATE INDEX `tracker_links_to` ON `tracker_links` (`project_id`,`to_key`);