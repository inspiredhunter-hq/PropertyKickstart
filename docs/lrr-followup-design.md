# ACT-800 workbook follow-up: Brevo design (DRAFT, switched OFF)

Status: draft for Hanna's approval, 12/12/2026. Nothing here is active. Build in the QA Brevo set-up first, and never activate without approval.

## Email
- Template: docs/lrr-followup-email.html (subject "Your first property in the workbook").
- Question: "When you tried your first property, what was the hardest piece of information to find?"
- Sender: hanna@propertykickstart.co.uk. Reply-To: hanna+workbook-feedback@propertykickstart.co.uk, on this template only. The delivery email (template #52 / QA equivalent) keeps its current Reply-To.
- Replies go to the PK inbox, where a Gmail filter applies the label "Landlord Register · Workbook feedback" (no archive, no mark-as-read).

## Segment (all must be true)
- In list #33 "PK | Landlord Register Readiness" (QA: list #35), so a workbook request is present. Also LRR_REQUESTED_DATE is not empty.
- OPT_IN is true. This is the separate PK updates choice (PK-LRR-MKT-v1). It is not the tracked workbook email choice.
- Not unsubscribed or blocklisted (emailBlacklisted false). Brevo also skips unsubscribed contacts at send time.
- LRR_FOLLOWUP_SENT is not true.

## Trigger and delay
- Automation entry: "Contact added to list" #33 (QA #35). Repeat requests don't re-add a contact who is already in the list, so they don't create a new entry.
- Then wait 3 days (proposed, "a few days"; final delay TBC with Hanna).
- Then check the segment conditions above at send time. If any fails, exit.

## De-duplication (two layers)
1. Automation setting: re-entry not allowed (a contact can go through it once only).
2. A once-only attribute, LRR_FOLLOWUP_SENT (boolean). The automation sets it to true right after the send and checks it is not true before sending. The site never writes it (covered by a test in tests/lrr-workbook.test.mts), so a later workbook request can't reset it.
- Attribute to create: LRR_FOLLOWUP_SENT (boolean) in QA, then production on approval.

## Status
- Template: draft / inactive. Automation: OFF (draft). Production: unchanged.

## Access needed to build this in QA
- A working Brevo route for Toby that can edit templates and automations in the QA set-up only. Options: (a) reconnect a Brevo connector with a QA-scoped key, or (b) Hanna or Paul builds it in the Brevo UI from this document.
- Not the production key "PK Hub LRR Workbook funnel", and no key values in chat or records.
