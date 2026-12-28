-- a code whose authorizing token is already gone can no longer be exchanged
DELETE FROM "McpAuthCode" WHERE "parentTokenId" IS NULL;

-- DropForeignKey
ALTER TABLE "McpAuthCode" DROP CONSTRAINT "McpAuthCode_parentTokenId_fkey";

-- AddForeignKey
ALTER TABLE "McpAuthCode" ADD CONSTRAINT "McpAuthCode_parentTokenId_fkey" FOREIGN KEY ("parentTokenId") REFERENCES "McpToken"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "McpOauthClient" ADD COLUMN "sourceHash" TEXT;

-- CreateIndex
CREATE INDEX "McpOauthClient_sourceHash_createdAt_idx" ON "McpOauthClient"("sourceHash", "createdAt");

-- CreateIndex
CREATE INDEX "McpOauthClient_clientName_idx" ON "McpOauthClient"("clientName");
