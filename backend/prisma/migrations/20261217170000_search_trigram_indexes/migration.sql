-- Trigram indexes for the `ILIKE '%term%'` searches on jobs and freelancers.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- CreateIndex
CREATE INDEX "Job_title_idx" ON "Job" USING GIN ("title" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "Job_description_idx" ON "Job" USING GIN ("description" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "User_stellarAddress_idx" ON "User" USING GIN ("stellarAddress" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "User_displayName_idx" ON "User" USING GIN ("displayName" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "User_bio_idx" ON "User" USING GIN ("bio" gin_trgm_ops);
