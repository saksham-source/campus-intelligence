# Phase 3 verification

Run the shared migration and seed commands against a disposable PostgreSQL database. Start both the web process and the worker. Sign into organization `malwa` with the local seed password.

| Account | Workspace |
| --- | --- |
| `department@malwa.example` | Workload, exceptions, and department dashboard |
| `timetable@malwa.example` | Timetable studio, repair, version comparison, and submission |
| `registrar@malwa.example` | Comparison, approval, publication, and campus summaries |
| `neha@malwa.example`, `arjun@malwa.example`, `leena@malwa.example` | Personal published schedules, workload, and review requests |
| `campus-desk@malwa.example` | Booking approvals, requests, escalation, replacement offers, and campus settings |

The teaching-term seed uses the 33 Section B students already present in Admissions. Completing Riya's first instalment adds her to B2. The published version stays in place and the worker records the capacity finding. Candidate version 3 shows the 34-person section in the 30-seat Lab 2 and Kulkarni's overlapping Section A lab. The selected repair offers the two seeded placements. With the suggested placements enabled, it changes two of 64 meetings and shows zero hard findings. Approve and publish from a separate registrar session.

The lab capacity practice term configures one laboratory and 34 hours of demand against 30 room hours. The allocation practice term provides independent two-hour course offerings for the workload limit check.

The studio accepts candidate JSON as a file or pasted text. Provide an array of meetings with `id`, `offering_id`, `weekday`, `start_minute`, `end_minute`, `room_id`, `teacher_id`, and optional `locked`. Keep published locks in their original cells. The checker records findings on the imported draft for review.

The scheduler captures its inputs in a single PostgreSQL statement. Workers search the captured data and recheck against current inputs when they change during a run. Room changes and disabling a teacher refresh findings on affected versions. The studio lists affected meetings and shows the resulting workload for substitute options.

## Observed checks

- Codex browser passed 336 distinct combinations of section, teacher, room, and conflict filters on version 3. Each case compared the rendered meetings with the matching set from the unfiltered view.
- The browser also verified workload filters and the 20-of-18-hour refusal, the 18-of-18 and 16-of-18 split, the 34-versus-30 preflight, the repair diff, publication and both timetable downloads. Campus Desk checks covered booking, the cleaning buffer and its two alternatives, at-risk transitions, requester agreement, replacement history, a critical request, the optional-photo step, assignment, resolution and reopening.
- Rooms remained scrollable inside the calendar on the browser's three tested responsive settings. The empty-file browser chooser timed out. The API integration suite covers empty-file refusal and a PNG upload through the private storage worker fixture.

`timetable_published` includes affected student and teacher IDs. The worker also prepares a deduplicated notice for an incoming student when the existing publication fits. Guardian consent preview, send-time consent checks, and delivery belong to the Phase 4 release. Institutional emergency contact details and photo scanning and storage use the deployed campus configuration. The seeded contact is synthetic.
