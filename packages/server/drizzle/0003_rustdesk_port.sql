ALTER TABLE `projects` ADD `rustdesk_port` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `projects_rustdesk_port_unique` ON `projects` (`rustdesk_port`);