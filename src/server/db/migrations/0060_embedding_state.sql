CREATE TABLE "ai_embedding_state" (
	"key" varchar(32) PRIMARY KEY NOT NULL,
	"fingerprint" varchar(255) NOT NULL,
	"updated_at" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
);
