-- github_issues becomes tracker_issues: every existing column and row is kept as it is, and each
-- existing row is a GitHub issue keyed `#<number>`. The new lifecycle columns start null.
CREATE TABLE `tracker_issues` (
	`project_id` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`state` text NOT NULL,
	`url` text NOT NULL,
	`labels` text NOT NULL,
	`author` text,
	`etag` text,
	`body` text,
	`comments` integer DEFAULT 0 NOT NULL,
	`created_at` text,
	`updated_at` text NOT NULL,
	`closed_at` text,
	`state_reason` text,
	`synced_at` text NOT NULL,
	`tracker` text DEFAULT 'github' NOT NULL,
	`key` text NOT NULL,
	`external_id` text,
	`type` text,
	`type_name` text,
	`parent_key` text,
	`child_count` integer,
	`open_child_count` integer,
	`blocked_by` text,
	`phase` text,
	`initiative` text,
	`priority` text,
	`assignee` text,
	`delegate` text,
	`status_name` text,
	`checklist` text,
	`extra` text,
	CONSTRAINT `tracker_issues_pk` PRIMARY KEY(`project_id`, `number`)
);
--> statement-breakpoint
INSERT INTO `tracker_issues` (`project_id`, `number`, `title`, `state`, `url`, `labels`, `author`, `etag`, `body`, `comments`, `created_at`, `updated_at`, `closed_at`, `state_reason`, `synced_at`, `tracker`, `key`)
SELECT `project_id`, `number`, `title`, `state`, `url`, `labels`, `author`, `etag`, `body`, `comments`, `created_at`, `updated_at`, `closed_at`, `state_reason`, `synced_at`, 'github', '#' || `number` FROM `github_issues`;
--> statement-breakpoint
DROP TABLE `github_issues`;
--> statement-breakpoint
CREATE TABLE `tracker_sync_state` (
	`project_id` text PRIMARY KEY,
	`tracker` text NOT NULL,
	`cursor` text,
	`rev` text,
	`baseline_at` text,
	`last_sync_at` text,
	`last_error` text,
	`updated_at` text NOT NULL
);
