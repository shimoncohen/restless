-- CreateEnum
CREATE TYPE "run_state" AS ENUM ('pending', 'starting', 'running', 'finished', 'aborted', 'error');

-- CreateTable
CREATE TABLE "runs" (
    "id" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "state" "run_state" NOT NULL DEFAULT 'pending',
    "started_by" TEXT NOT NULL,
    "image" TEXT NOT NULL,
    "pods" INTEGER NOT NULL,
    "peak_rate" INTEGER NOT NULL,
    "targets" JSONB NOT NULL,
    "overall" JSONB,
    "safety" JSONB NOT NULL,
    "reason" TEXT,
    "exit_codes" JSONB,
    "restarted_from" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_items" (
    "id" SERIAL NOT NULL,
    "run_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "scenario" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "rate" INTEGER NOT NULL,
    "duration_sec" INTEGER NOT NULL,
    "goals" JSONB,

    CONSTRAINT "run_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "target_locks" (
    "target" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "target_locks_pkey" PRIMARY KEY ("target")
);

-- CreateIndex
CREATE INDEX "runs_environment_state_idx" ON "runs"("environment", "state");

-- CreateIndex
CREATE INDEX "runs_created_at_idx" ON "runs"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "run_items_run_id_position_key" ON "run_items"("run_id", "position");

-- CreateIndex
CREATE INDEX "target_locks_run_id_idx" ON "target_locks"("run_id");

-- AddForeignKey
ALTER TABLE "run_items" ADD CONSTRAINT "run_items_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "target_locks" ADD CONSTRAINT "target_locks_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
