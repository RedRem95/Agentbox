ALTER TABLE `push_subscriptions` ADD `events` text;--> statement-breakpoint
ALTER TABLE `push_subscriptions` ADD `private` integer DEFAULT false NOT NULL;