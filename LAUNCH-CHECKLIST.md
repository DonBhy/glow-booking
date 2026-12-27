# Glow Booking: launch checklist

Checked on Friday 27 November 2026, version 1.9.

**How it was tested.** In practice mode, with the real booking system and
database rules but WhatsApp messages captured instead of sent. The clock was
moved forward to check the timed messages. Demo salon: Glow Beauty Studio,
with a second salon beside it.

**Result.** 19 of the 20 points pass. Point 18 (mobile phone) passes in a real
browser at phone size, but has not been tried on a real handset.

**Not covered by this check.** Nothing here was sent through real WhatsApp,
because the system is not connected or hosted yet. The "Before going live"
list at the end covers that part. It cannot be skipped.

Run the check again at any time: `npm run test:launch` (21 checks, about 20 seconds).

## The 20 points

| # | What must work | Result | What was actually checked |
|---|---|---|---|
| 1 | A client can book an appointment | Pass | Amina books Full Glam with Grace, Thursday 10:00 AM, by tapping only. Saved as Confirmed with a GB reference and the price KES 8,000. |
| 2 | A client cannot book an unavailable time | Pass | Taken times are not offered. A tap on a taken time, a Sunday, before opening, during the 1:00 PM break, too late to finish before closing, and a date more than 60 days ahead are each refused with a reason. Nothing was booked. |
| 3 | Two clients cannot book the same makeup artist at the same time | Pass | Two clients reach "Confirm" for Aisha at 2:00 PM and tap at the same moment. One is confirmed, the other is told the time was just taken and offered other times. The database also refuses a forced second booking. |
| 4 | A client can reschedule | Pass | Amina moves 10:00 AM to 3:00 PM through "View my appointment". Old booking marked Rescheduled, new one Confirmed with a new reference, same service, artist and price. |
| 5 | A client can cancel | Pass | Fatuma cancels. She is asked "Are you sure you want to cancel this appointment?" first; nothing changes until she taps Yes. Then the status is Cancelled and she gets a message. |
| 6 | A cancelled appointment releases the time | Pass | 10:00 AM with Grace was not offered before the cancellation, is offered after it, and Halima books it. |
| 7 | A client receives a booking confirmation | Pass | Message has the reference, service, date, time, makeup artist, place and her first name, with buttons. |
| 8 | Reminder 24 hours before | Pass | Nothing at 2:59 PM the day before a 3:00 PM appointment; one reminder at 3:00 PM, once only. It is the approved template with the 7 details. Tapping CONFIRM answers "Thank you, Amina. Your appointment is confirmed." |
| 9 | Morning-of reminder | Pass | Nothing at 7:59 AM; one reminder at 8:00 AM, once. No reminder for the cancelled appointment or for the old time that was moved. |
| 10 | Owner's morning report at 7:30 AM EAT | Pass | Nothing at 7:29 AM; exactly one at 7:30 AM Nairobi time, to the owner's number. |
| 11 | Owner's evening report at 8:00 PM EAT | Pass | Nothing at 7:59 PM; exactly one at 8:00 PM Nairobi time. |
| 12 | Owner can add a service and change a price | Pass | "Bridal Henna" added at KES 3,000, changed to 3,500 in the dashboard. Clients see it on WhatsApp at 3,500. Other prices and bookings already made are unchanged. |
| 13 | Owner can add a makeup artist and set hours | Pass | "Mercy" added, Monday to Friday 12:00 to 4:00 PM. Clients are offered her times only inside those hours, and not on Saturday. |
| 14 | Owner can mark completed or no-show | Pass | Both set from the dashboard, shown in the day's list, and a slip can be put right. |
| 15 | Reports calculate revenue correctly | Pass | Evening: 5,000 + 8,000 = KES 13,000 for the two completed. The no-show (5,000) and the cancellation (3,500) are left out. Tomorrow: bridesmaids for 3 at 4,000 each = KES 12,000. Morning: KES 18,000 expected. The total matches a direct count from the database. |
| 16 | Reports show the correct number of appointments | Pass | Morning: 3 today, 2 unconfirmed, first appointment and busiest artist right. Evening: 2 completed, 1 cancelled, 1 no-show, the right two clients to follow up. Dashboard statistics agree. |
| 17 | One salon's data never appears in another's reports | Pass | A second salon had a KES 9,000 appointment the same day, booked from the same phone as a Glow client. Glow's reports show none of it and its totals did not move. The other salon's reports show only its own, and went to its own owner. |
| 18 | Works on a mobile phone | Pass in a phone-size browser. Not tried on a real phone. | Every WhatsApp message fits WhatsApp's limits. The dashboard and the onboarding page were opened in a real browser at phone size (320 px wide, iPhone and Android settings): every tab, no page errors, no buttons too small to tap, and a full booking made by tapping in "Try it". Three faults found and fixed (below). |
| 19 | An unexpected message does not crash it | Pass | 31 odd messages: empty, emoji only, 5,000 letters, code-like text, Arabic, Swahili, wrong dates, made-up buttons, another client's appointment buttons, the owner's report button. Each got a normal answer. Nothing was booked or changed. Broken or unsigned data sent to the web address was turned away and the system kept running. A voice note or a location gets the menu. |
| 20 | A clear fallback when it does not understand | Pass | Reply: "Thank you for your message. To help you quickly, please tap one of the options below." with Book appointment / View my appointment / Help. Help gives the opening hours and the salon's number. A booking left half done for over an hour does not get confirmed by a late tap. |

## Faults found and fixed during this check

1. On a narrow Android screen, "Hours & days off" was wider than the screen and scrolled sideways. Fixed.
2. Text boxes used small type, which makes iPhones zoom in when a box is tapped. Now 16 px everywhere.
3. On a phone, the open tab could sit out of sight in the row of tabs. It now scrolls into view.

## Limits to know about

- **Reminders after a long outage.** If the system is off for more than 3 hours
  across a reminder time, that reminder is skipped rather than sent late. Use
  hosting that stays on.
- **Bookings made late.** A booking made less than 24 hours ahead gets no
  24-hour reminder; one made after 8:00 AM on the day gets no morning reminder.
- **No-shows.** At 8:00 PM, finished appointments still marked Confirmed are
  counted as Completed. A no-show appears in the report only if the salon marks
  it before then.
- **Morning reminder and the 12-hour rule.** RESCHEDULE and CANCEL on the
  8:00 AM reminder answer with the 12-hour policy. CONFIRM works.
- **Database.** This check ran on the built-in practice database. Run it once
  on your hosted PostgreSQL before launch:
  `TEST_DATABASE_URL=... npm test` on an empty test database.

## Before going live (to do with the real WhatsApp number)

Setup

- [ ] Hosting running, with PostgreSQL, and `DATABASE_URL` set
- [ ] `WHATSAPP_MODE=live`, access token, app secret and verify token set
- [ ] `PLATFORM_ADMIN_PASSWORD` set; owner dashboard password changed from the first one
- [ ] Webhook address verified in Meta
- [ ] Salon's WhatsApp Business number and Phone number ID entered at `/platform`
- [ ] Owner's WhatsApp number entered (reports go there)
- [ ] All six templates approved by Meta: glow_appointment_reminder, glow_booking_update, glow_morning_report, glow_morning_report_empty, glow_evening_summary, glow_evening_summary_empty
- [ ] `npm test` and `npm run test:launch` pass on the hosted database

On a real phone, messaging the real number

- [ ] Send "Hi": the menu arrives with three buttons
- [ ] Book an appointment by tapping; the confirmation arrives
- [ ] From a second phone, try the same artist and time: it is refused
- [ ] Reschedule it; then cancel it; the time is offered again
- [ ] Send a voice note, a photo and a random sentence: the menu comes back each time
- [ ] Book one for this time tomorrow and wait: the 24-hour reminder arrives, and CONFIRM works
- [ ] Next morning: the 8:00 AM reminder arrives
- [ ] Owner's phone: the report arrives at 7:30 AM and at 8:00 PM, and "View full report" works
- [ ] The owner has **not** messaged the number for 24 hours before one of the reports (this proves the templates work)
- [ ] Owner opens the dashboard on her own phone: logs in, adds a service, marks an appointment completed
- [ ] With two salons live: message each number from the same phone and check each shows only its own services
