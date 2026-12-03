CREATE TABLE `breakdown_proposals` (
	`project_id` text NOT NULL,
	`issue_key` text NOT NULL,
	`revision` integer NOT NULL,
	`issue_number` integer NOT NULL,
	`children` text NOT NULL,
	`proposed_at` text NOT NULL,
	CONSTRAINT `breakdown_proposals_pk` PRIMARY KEY(`project_id`, `issue_key`, `revision`)
);
