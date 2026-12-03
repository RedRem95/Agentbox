CREATE TABLE `port_labels` (
	`project_id` text NOT NULL,
	`port` integer NOT NULL,
	`label` text NOT NULL,
	`session` text,
	`updated_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE cascade ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `port_labels_pk` ON `port_labels` (`project_id`,`port`);--> statement-breakpoint
ALTER TABLE `projects` ADD `app_ports` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `app_port_count` integer;