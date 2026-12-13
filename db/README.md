# Database functions kept in the repo

The site's Postgres functions live in Supabase and were originally created by hand. Anything
changed since then is recorded here so a rebuilt project can be restored and so the code and the
database can be compared.

- `b36_submit_serpentine_pick.sql`: the pick RPC. Opens the next turn with a clock of
  `b36_draft_state.clock_seconds` (falls back to 600 when the column is null). The server code
  reads the same length from `VITE_DRAFT_CLOCK_SECONDS`; set both to the same value.

Applied to: `big36-playoff` (ropwkvguomalkkpoclkm) on 2026-12-13 with `clock_seconds = 300`.
Not applied to the main 36football.com project, whose function still says 10 minutes and whose
`clock_seconds` is 600, so both read the same there either way.
