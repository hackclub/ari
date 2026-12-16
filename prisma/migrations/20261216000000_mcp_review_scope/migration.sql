-- AlterTable
ALTER TABLE "McpToken" ADD COLUMN "canReview" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "McpAuthCode" ADD COLUMN "canReview" BOOLEAN NOT NULL DEFAULT false;
