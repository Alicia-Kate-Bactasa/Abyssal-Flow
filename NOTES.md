# Progress Notes

Cycle and period data live in Supabase; no schema changes were made.

## 2026-12-20: data safety and auth (`fix/data-safety-and-auth`)
- Logging out or signing in no longer risks deleting rows: the store only writes the single day being logged, and reset is memory only.
- Profile and mood/symptom logs reload on every sign-in, not just on app start.
- Period saves run one at a time and restore the old history if the insert fails.
- Onboarding no longer deletes saved history on mount; birthday no longer shifts by a day.
- Log out now ends the Supabase session. OTP screen accepts 6-8 digit codes.
- Logging targets the day on the focused screen (default today) and pre-fills what is already logged.

## Not verified
- Nothing was run on a device or simulator, or against the live database.
