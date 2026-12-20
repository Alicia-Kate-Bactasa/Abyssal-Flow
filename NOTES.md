# Progress Notes

Cycle and period data live in Supabase; no schema changes were made.

## 2026-12-20: data safety and auth (`fix/data-safety-and-auth`)
- Logging out or signing in no longer risks deleting rows: the store only writes the single day being logged, and reset is memory only.
- Profile and mood/symptom logs reload on every sign-in, not just on app start.
- Period saves run one at a time and restore the old history if the insert fails.
- Onboarding no longer deletes saved history on mount; birthday no longer shifts by a day.
- Log out now ends the Supabase session. OTP screen accepts 6-8 digit codes.
- Logging targets the day on the focused screen (default today) and pre-fills what is already logged.

## 2026-12-20: cycle math (`fix/cycle-math`)
All math is in `lib/cycle-stats.ts` (tests: `npm test`). Screens must not recompute it.
- Period: logged days at most 2 apart. Cycle length: mean of the last 6 start-to-start gaps of 21-45 days, else the self-reported value.
- Period length: mean of the last 6 finished periods (an ongoing one is excluded), default 5.
- Ovulation: 14 days before the next period. Fertile window: 5 days before to 1 day after; hidden on hormonal birth control.
- Late periods are reported as late; cycle day keeps counting from the last logged start.
- Irregular cycles show "±N days" in Insights instead of painting extra predicted days.
- Future days cannot be logged. History starting mid-cycle or fewer than two periods means rougher estimates.

## Open items
- No way to delete a single day's mood/symptom log.
- Switching months in the quick-log popup discards unsaved period taps.
- Saving period dates is delete-then-insert from the client; a database function would make it atomic.
- Supabase row-level security was not reviewed (schema is not in this repo).

## Not verified
- Nothing was run on a device or simulator, or against the live database.
