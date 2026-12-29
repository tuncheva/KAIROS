CREATE TABLE "user_upload" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "user_upload_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" varchar(255) NOT NULL,
	"file_key" varchar(256) NOT NULL,
	"route" varchar(32) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_upload_file_key_unique" UNIQUE("file_key")
);
--> statement-breakpoint
ALTER TABLE "user_upload" ADD CONSTRAINT "user_upload_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_upload_user_idx" ON "user_upload" USING btree ("user_id");