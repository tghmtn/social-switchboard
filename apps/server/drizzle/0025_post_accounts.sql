CREATE TABLE "post_accounts" (
	"workspace_id" uuid NOT NULL,
	"media_id" text NOT NULL,
	"account_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "post_accounts_workspace_id_media_id_pk" PRIMARY KEY("workspace_id","media_id")
);
--> statement-breakpoint
ALTER TABLE "post_accounts" ADD CONSTRAINT "post_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;