# Phase 3 verification

Run the shared migration and seed commands against a disposable PostgreSQL database. Start both the web process and the worker. Sign into organization `malwa` with the local seed password.

| Account | Workspace |
| --- | --- |
| `department@malwa.example` | Workload, exceptions, and department dashboard |
| `timetable@malwa.example` | Timetable studio, repair, version comparison, and submission |
| `registrar@malwa.example` | Comparison, approval, publication, and campus summaries |
| `neha@malwa.example`, `arjun@malwa.example`, `leena@malwa.example` | Personal published schedules, workload, and review requests |
| `campus-desk@malwa.example` | Booking approvals, requests, escalation, replacement offers, and campus settings |
| `guardian-sanjay@malwa.example`, `guardian-schedule-demo@malwa.example` | Synthetic guardian accounts with sharing off until a student grants it |

The teaching-term seed uses the 33 Section B students already present in Admissions. Completing Riya's first instalment adds her to B2. The published version stays in place and the worker records the capacity finding. Candidate version 3 shows the 34-person section in the 30-seat Lab 2 and Kulkarni's overlapping Section A lab. The selected repair offers the two seeded placements. With the suggested placements enabled, it changes two of 64 meetings and shows zero hard findings. Approve and publish from a separate registrar session.

The lab capacity practice term configures one laboratory and 34 hours of demand against 30 room hours. The allocation practice term provides independent two-hour course offerings for the workload limit check.

The studio accepts candidate JSON as a file or pasted text. Provide an array of meetings with `id`, `offering_id`, `weekday`, `start_minute`, `end_minute`, `room_id`, `teacher_id`, and optional `locked`. Keep published locks in their original cells. The checker records findings on the imported draft for review.

The scheduler captures its inputs in a single PostgreSQL statement. Workers search the captured data and recheck against current inputs when they change during a run. Room changes and disabling a teacher refresh findings on affected versions. The studio lists affected meetings and shows the resulting workload for substitute options.

## Observed checks

- Codex browser passed 336 distinct combinations of section, teacher, room, and conflict filters on version 3. Each case compared the rendered meetings with the matching set from the unfiltered view.
- The browser also verified workload filters and the 20-of-18-hour refusal, the 18-of-18 and 16-of-18 split, the 34-versus-30 preflight, the repair diff, publication and both timetable downloads. Campus Desk checks covered booking, the cleaning buffer and its two alternatives, at-risk transitions, requester agreement, replacement history, a critical request, the optional-photo step, assignment, resolution and reopening.
- Rooms remained scrollable inside the calendar on the browser's three tested responsive settings. The empty-file browser chooser timed out. The API integration suite covers empty-file refusal and a PNG upload through the private storage worker fixture.

## Schedule notices and the Section C fixture

Section C starts with 12 learners, group C1, and classroom space on the teaching term's live schedule. The integration fixture enrolls one more student and replays the enrollment. The student sees C1 and the same published version, with one enrollment confirmation and no new timetable version. It then enrolls another student after setting the room to 13 seats. The current publication remains visible with the 14-versus-13 finding and one repair draft.

The publication event carries the affected student and teacher IDs. A valid enrollment produces a notice for just the incoming student. Both sources feed **Schedule notices**. The registrar verifies a synthetic student–guardian link there, and the student allows it from **Timetable sharing**. The coordinator previews the eligible count and queues the notice. The worker checks the same link, active enrollment and consent decision again. A guardian can see the delivered schedule in **Shared schedules** while that consent remains active. The schedule notice uses the authenticated portal channel.

The Codex browser exercised the Version 3 filter matrix, both validation findings, the repair and registrar transitions, the C1 confirmation on Version 2, and Riya's B2 on Version 4. It also verified one allowed guardian delivery and an empty portal for the other guardian. The PostgreSQL suite covers duplicate workers, withdrawal after preview, invalid input, and access boundaries. The browser file chooser did not complete the native zero-byte upload check. The browser did verify missing input, malformed JSON, and an empty candidate array.

Institutional emergency contact details and photo scanning and storage use the deployed campus configuration. The seeded contact is synthetic.

## Timetable and workload screen verification

- The Codex browser exercised 336 section, teacher, room, and conflict-filter combinations and compared the displayed meeting IDs with the expected set in each case. Further checks covered responsive overflow, empty drafts, malformed and zero-byte imports, off-grid meeting recovery, generation progress, Stop, locks, and version comparison.
- The 34-student fixture produced the 30-seat room finding and the teacher clash. Repair placed 64 of 64 meetings and changed two with zero hard findings. The publication comparison showed Kulkarni at 18 of 18 hours and Rao at 16 of 18. The registrar reviewed and published the repair, and the notice reached the preview queue.
- The Section B2 student saw Version 2 during review and Version 4 after publication. The in-app print preview, Section B PDF, and ICS contained B2 and excluded B1. The downloaded ICS was also checked for CRLF line endings, folded line lengths, and scoped recurring entries. [iCalendar specification](https://www.rfc-editor.org/rfc/rfc5545.html)
- The browser checked qualified-only filtering, proposed hours, the 20-of-18 refusal, assignment confirmation, both workload empty states, and an exception request. Consecutive teacher review submissions and availability edits updated without reloading the page.
