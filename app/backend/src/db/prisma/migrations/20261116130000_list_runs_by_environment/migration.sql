-- DropIndex
DROP INDEX "runs_created_at_idx";

-- CreateIndex
CREATE INDEX "runs_environment_created_at_idx" ON "runs"("environment", "created_at");
