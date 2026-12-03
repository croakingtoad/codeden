CREATE TABLE `itsaplan_runs` (
	`base_url` text NOT NULL,
	`run_id` integer NOT NULL,
	`agent_user_id` text NOT NULL,
	`trigger` text NOT NULL,
	`prompt` text NOT NULL,
	`system_prompt` text NOT NULL,
	`attempts` integer NOT NULL,
	`trace_events` integer NOT NULL,
	`issue_id` integer,
	`issue_identifier` text,
	`session_id` text,
	`status` text NOT NULL,
	`claimed_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT `itsaplan_runs_pk` PRIMARY KEY(`base_url`, `run_id`)
);
