CREATE TABLE `factory_item_steps` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`item_id` text NOT NULL,
	`project_id` text NOT NULL,
	`type` text,
	`step` text NOT NULL,
	`entered_at` text NOT NULL,
	`left_at` text
);
--> statement-breakpoint
CREATE INDEX `factory_item_steps_item` ON `factory_item_steps` (`item_id`,`left_at`);--> statement-breakpoint
CREATE INDEX `factory_item_steps_project` ON `factory_item_steps` (`project_id`,`left_at`);