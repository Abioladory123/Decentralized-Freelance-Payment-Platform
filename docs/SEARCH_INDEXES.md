# Search indexes

Job search (`GET /api/jobs?q=`) and the freelancer directory (`?search=`) match
with `ILIKE '%term%'`. A btree index cannot serve a leading wildcard, so
migration `20261217170000_search_trigram_indexes` adds `pg_trgm` GIN indexes on
`Job.title`, `Job.description`, `User.stellarAddress`, `User.displayName` and
`User.bio`. The queries themselves are unchanged, so results are the same.

Both search inputs are capped at 200 characters.

## Checking the query plan

No plans or timings have been recorded for this change yet. To capture them,
run this against a database with realistic data, before and after the migration:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM "Job"
WHERE title ILIKE '%design%' OR description ILIKE '%design%';
```

With the indexes in use the plan shows `BitmapOr` over `Job_title_idx` and
`Job_description_idx`. Postgres may still pick a sequential scan on a small
table, and terms shorter than three characters have no trigrams to look up.
