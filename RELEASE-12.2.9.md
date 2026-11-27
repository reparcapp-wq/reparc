# RepArc 12.2.9 — reliability and report-status fixes

- Updated Next.js to 16.4.6, React/React DOM and React Server Components to 19.2.9, and compatible TypeScript ESLint dependencies to address current registry security findings.
- Today’s unlogged scheduled workout is “Planned today”; future scheduled dates are “Upcoming,” rather than already missed. Adherence defaults to the local calendar date.
- An unfinished make-up workout keeps its explicit calendar slot in Progress, analysis period selection, CSV export and Train’s saved-session lookup. The actual performance date remains unchanged for recovery. Filing a partial record does not fulfill a scheduled day or advance progression.
- Partial make-up reports say “Partially recorded,” and multiple records no longer imply multiple completed workouts.
- No database migration, historical set rewrite, new telemetry, or load-prescription change.

Security references: [React Server Components advisory](https://github.com/advisories/GHSA-xqc2-xf4c-x3h3), [Next.js advisory](https://github.com/advisories/GHSA-vvgp-ww4w-46vf). Registry findings were checked on 2026-11-27. An audit is a point-in-time check, not a guarantee against future advisories or evidence of exploitation.

Validation results are recorded in AUDIT-2026-11-27.md.
