CREATE TABLE `proxies` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`host` text NOT NULL,
	`port` integer NOT NULL,
	`username` text,
	`password_enc` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "proxies_type_check" CHECK("proxies"."type" in ('socks5', 'http'))
);
--> statement-breakpoint
ALTER TABLE `devices` ADD `proxy_mode` text DEFAULT 'none' NOT NULL CHECK(`devices`.`proxy_mode` in ('none', 'jumpDevice', 'customProxy'));--> statement-breakpoint
ALTER TABLE `devices` ADD `jump_device_id` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `proxy_id` text;