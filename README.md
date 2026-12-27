# Glow Booking

WhatsApp appointment booking for makeup salons. Version 1.

Clients book, move and cancel their makeup appointments on WhatsApp by tapping
buttons and lists. The salon owner gets a report on WhatsApp every morning and
evening, and manages everything from a simple dashboard.

## What version 1 does

1. Clients book makeup appointments through WhatsApp.
2. Appointments are stored in a permanent PostgreSQL database.
3. Double bookings are impossible (the database itself refuses them).
4. Clients get a booking confirmation.
5. Clients get two reminders: 24 hours before, and at 8:00 AM on the morning of
   the appointment (East Africa Time).
6. Clients can reschedule or cancel.
7. The owner gets a morning report at 7:30 AM East Africa Time.
8. The owner gets an evening report at 8:00 PM East Africa Time.
9. The owner manages services, makeup artists, working hours and appointments in the dashboard.

It supports many salons in one installation. It starts with one demo salon.

Not in version 1, on purpose: payments, M-Pesa, cards, deposits, invoices,
refunds, inventory, payroll, loyalty programmes and marketing campaigns.
Service prices are shown for information only.

## Try it in 2 minutes (practice mode)

You need Node.js 20 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000/admin. The first start creates the demo salon
"Glow Beauty Studio" and prints the dashboard login (it is also saved in
`data/demo-login.txt`).

In practice mode nothing is sent to WhatsApp. Open the **Try it** tab to chat as
a client or as the owner. It runs the real booking system, so bookings made
there show up under **Appointments**.

Practice mode keeps its data in the `data/` folder. Use it for trying things
out only. For a real salon, use PostgreSQL (next section).

## The demo salon: Glow Beauty Studio

- Nairobi, Kenya. Time zone Africa/Nairobi. Prices in Kenyan Shillings (KES).
- Open Monday to Saturday, 9:00 AM to 7:00 PM. Closed on Sundays.

| Service | Price | Time |
| --- | --- | --- |
| Soft Glam Makeup | KES 5,000 | 90 minutes |
| Full Glam Makeup | KES 8,000 | 120 minutes |
| Bridal Makeup Trial | KES 6,000 | 120 minutes |
| Bridal Makeup on Wedding Day | KES 25,000 | 240 minutes |
| Bridesmaids Makeup | KES 4,000 per person | 60 minutes per person |
| Photoshoot Makeup | KES 7,000 | 120 minutes |
| Eyebrow Shaping and Tinting | KES 1,500 | 45 minutes |
| Lash Extensions | KES 3,500 | 90 minutes |

| Makeup artist | Works | Break | Services |
| --- | --- | --- | --- |
| Grace, Senior Makeup Artist | Monday to Saturday, 9:00 AM to 7:00 PM | 1:00 PM to 2:00 PM | All |
| Aisha, Makeup Artist | Tuesday to Saturday, 10:00 AM to 6:00 PM | 1:00 PM to 2:00 PM | Soft Glam, Full Glam, Photoshoot Makeup, Eyebrow Shaping and Tinting, Lash Extensions |

The two phone numbers are empty until you enter them. Either put them in `.env`
before the first start:

```
DEMO_OWNER_WHATSAPP=0712345678      # the owner, for the 7:30 AM and 8:00 PM reports
DEMO_BOOKING_WHATSAPP=0798765432    # the salon's WhatsApp number that clients write to
```

or type them in the dashboard under **Settings** at any time. No reports are
sent until the owner number is filled in.

### When a booking is refused

A time is never offered, and is refused if someone tries to force it, when:

- it is outside the salon's opening hours or the makeup artist's working hours
- the appointment would run into the artist's break (a 90 minute service cannot
  start at 12:00, because it would end at 1:30 PM)
- it is a Sunday, or any day the salon is closed
- the makeup artist does not work that day (Aisha on Mondays)
- the makeup artist already has an appointment that overlaps
- the makeup artist does not do that service

The same rules apply to bookings the owner makes in the dashboard.

### Booking rules

1. **No double bookings.** Two clients can never have the same makeup artist at
   the same time. The database itself refuses it (`no_double_booking_live`).
2. **Checked again at the moment of confirming:** the salon is open that date,
   the time is inside working hours, the artist works that day, the service
   finishes before closing time, the artist has no other appointment, and the
   time does not run into her break.
3. **15 minutes for cleaning and preparation** are kept free after every
   appointment. A 10:00 to 10:45 appointment keeps the artist busy until 11:00.
   The gap sits between appointments only: an appointment may still end exactly
   at closing time or at the start of a break. Change the minutes in Settings.
4. **An unavailable time** gets a short reason and three buttons with the next
   three closest free times (the same day first, then the following days).
5. **60 days ahead at most.** Further than that the client reads: "We currently
   accept bookings up to 60 days in advance." A client may also type a date
   ("15 March"); the time is still chosen by tapping.
6. **Today:** only times that are still ahead are shown (at least 60 minutes
   from now by default, changeable in Settings).
7. **Booking references** count up one by one for the whole system: GB-1001,
   GB-1002, GB-1003. A booking that is refused does not use up a number.
8. **Saved for every booking:** booking reference, salon ID, client WhatsApp
   number, client name, service, makeup artist, appointment date, start time,
   end time, status (Confirmed, Cancelled, Rescheduled, Completed, No-show),
   reminder sent (Yes or No), created at, updated at. See them all in the
   database view `booking_records`, or download them from the dashboard with
   **Download all bookings** (a CSV file for Excel or Google Sheets).

### View my appointment, reschedule, cancel

1. The client taps **View my appointment**. She is asked for the WhatsApp
   number used to make the booking. She can type it, or tap **Use this number**
   if it is the number she is chatting from.
2. If she types a *different* number, she is also asked for the booking
   reference (for example GB-1001) before anything is shown. This stops a
   stranger from seeing or cancelling another client's booking just by knowing
   her phone number. Three wrong tries end the search.
3. Every upcoming appointment for that number is shown, one message each, with
   booking reference, service, date, time, makeup artist and status, and the
   buttons **Reschedule**, **Cancel** and **Back to main menu**.
4. **Reschedule** shows the free dates and times for the same service and the
   same makeup artist. If she has no free day, the other makeup artists who do
   that service are offered; the client can also tap **Other makeup artists**
   herself. On Confirm, the old booking is saved with the status Rescheduled
   and gives its time back, and a new appointment is created with a new booking
   reference. Both happen together or not at all. The client gets a
   confirmation of the new appointment that also names the old reference.
5. **Cancel** asks "Are you sure you want to cancel this appointment?" with
   **Yes** and **No**. Yes sets the status to Cancelled, sends a cancellation
   confirmation, and the time is free for another client at that same moment.
6. Policy, shown with every appointment and every confirmation: "You can
   cancel or reschedule up to 12 hours before your appointment. For late
   cancellations, please contact the salon directly." Inside the 12 hours the
   Reschedule and Cancel buttons are not offered. The number of hours is in
   Settings. The salon can always move or cancel from the dashboard.

In the bookings download, the columns **Rescheduled from** and **Rescheduled
to** link an old booking to the new one. If a change is made from another
phone, the number on the booking is told about it too.

### Bridesmaids (per person)

Bridesmaids Makeup is priced and timed per person. The client taps how many
people, and the booking takes 60 minutes for each one, back to back with one
makeup artist: 3 people = 3 hours = KES 12,000. The largest group that fits is
5 (2:00 PM to 7:00 PM). Any service can be made "per person" in the dashboard.

## Going live

For a free test setup on Render and Supabase, follow `DEPLOY-FREE.md` step by step.
The rest of this section explains the same settings for any other host.

### 1. Database

Create a PostgreSQL database (version 13 or newer) and set `DATABASE_URL`.
Tables are created by themselves on the first start. The database user must be
allowed to run `CREATE EXTENSION btree_gist` (the database owner can).

### 2. WhatsApp Cloud API

You need a Meta Business account, a WhatsApp Business Account and a phone number
that is not already used in the normal WhatsApp app.

1. At developers.facebook.com create a Business app and add the **WhatsApp** product.
2. Add your phone number. Note its **Phone number ID**.
3. In Business Settings create a **System User**, give it the app and the WhatsApp
   account, and create a permanent token with `whatsapp_business_messaging` and
   `whatsapp_business_management`. This is `WHATSAPP_TOKEN`.
4. In the app's basic settings copy the **App Secret**. This is `WHATSAPP_APP_SECRET`.
5. Choose any long random text as `WHATSAPP_VERIFY_TOKEN`.
6. In WhatsApp > Configuration set the webhook:
   - Callback URL: `https://YOUR-DOMAIN/webhook`
   - Verify token: the same text as `WHATSAPP_VERIFY_TOKEN`
   - Subscribe to the **messages** field.
7. Create the six message templates below and wait for Meta to approve them.
8. Set `WHATSAPP_MODE=live` and restart.

The server must be reachable on https. Set `PUBLIC_URL` to its address and
`SECURE_COOKIES=true`.

### 3. Connect the salon to its number

Open `/platform`, tap **WhatsApp** on the salon, and enter its WhatsApp
Business number and its Phone number ID. See "Many salons (onboarding)" below.

Then log in to the salon's dashboard and check **Settings**: salon name,
address, phone number, and the owner's WhatsApp number for the reports.

### Message templates (needed by WhatsApp)

WhatsApp lets a business send normal messages (with buttons and lists) only
within 24 hours of the person's last message. After that, only templates
approved by Meta may be sent. Reminders, updates made by the salon and the
owner's reports often fall outside the 24 hours, so they need these templates.
Glow Booking uses a normal message when it can and the template when it must.

Create each one in WhatsApp Manager with category **Utility**, language
**English** (code `en`; change `WHATSAPP_TEMPLATE_LANG` if you pick another),
and **Quick reply** buttons in exactly this order.

**`glow_appointment_reminder`**

```
Hi {{1}}, this is a reminder for your appointment at {{2}}.

Service: {{3}}
Date: {{4}}
Time: {{5}}
Makeup Artist: {{6}}
Booking reference: {{7}}

Please reply CONFIRM to confirm your appointment, RESCHEDULE to change it, or CANCEL to cancel.
```
Buttons: `CONFIRM` · `RESCHEDULE` · `CANCEL`

`{{1}}` is the client's first name and `{{2}}` is the salon's name (Glow Beauty
Studio for the demo salon), so the same template works for every salon.

**`glow_booking_update`**

```
Hello {{1}}, here is an update from {{2}}.

{{3}}

Service: {{4}}
Makeup artist: {{5}}
Date: {{6}}
Time: {{7}}
Booking reference: {{8}}

Tap the button below to see your appointment.
```
Button: `View my appointment`

**`glow_morning_report`** (the 7:30 AM report)

```
GOOD MORNING, {{1}}

Today: {{2}}

Appointments today: {{3}}
Expected revenue: {{4}}
New bookings since yesterday: {{5}}
Cancellations: {{6}}
Unconfirmed appointments: {{7}}

First appointment:
{{8}}

Busiest makeup artist: {{9}}

Clients to follow up:
{{10}}

Tap the button below to see this report as a list.
```
Button: `View full report`

**`glow_morning_report_empty`** (the 7:30 AM report on a day with no appointments)

```
GOOD MORNING, {{1}}

Today: {{2}}

You have no appointments booked for today.

Would you like to view tomorrow’s bookings or update your services?
```
Buttons: `Tomorrow’s bookings` · `Update services`

**`glow_evening_summary`** (the 8:00 PM report)

```
EVENING SUMMARY — {{1}}

{{2}}

Completed appointments: {{3}}
Cancelled appointments: {{4}}
No-shows: {{5}}
Revenue booked today: {{6}}

Top service: {{7}}
Best-performing makeup artist: {{8}}

Tomorrow: {{9}}
Expected revenue: {{10}}

Clients to follow up:
{{11}}

Tap the button below to see this report as a list.
```
Button: `View full report`

**`glow_evening_summary_empty`** (the 8:00 PM report on a day with no appointments)

```
EVENING SUMMARY — {{1}}

{{2}}

No appointments were completed today.

Tomorrow: {{3}}
Expected revenue: {{4}}

Tap the button below to see tomorrow’s bookings.
```
Button: `Tomorrow’s bookings`

About the owner's reports: if the owner has written to the salon number in the
last 24 hours, the report arrives as a normal message. If not, it goes out as
the template. Template messages are charged by Meta at its usual rates.

### The evening report (8:00 PM East Africa Time, every day)

What each line means:

- **Completed appointments**: today's appointments that took place. Just before
  the report is sent, every appointment that has ended and is still "Confirmed"
  is marked "Completed" automatically. If a client did not come, mark her
  **No-show** in the dashboard (before or after the report; a Completed
  appointment can still be changed to No-show).
- **Cancelled appointments**: appointments that were for today and were cancelled.
- **No-shows**: today's appointments marked No-show.
- **Revenue booked today**: the prices of today's completed appointments added
  up. Glow Booking does not take payments, so this is the booked value, not
  money received.
- **Top service** and **Best-performing makeup artist**: the service and the
  artist with the most completed appointments today. If two are level, both
  are named.
- **Tomorrow** and **Expected revenue**: tomorrow's appointments that are not
  cancelled, and their prices added up.
- **Clients to follow up**: today's clients who did not attend or cancelled.
  If there are none, the list says "None."

If there were no appointments for today at all, the short version is sent.
In the template the follow-up clients sit on one line, separated by ";", and
**View full report** brings one client per line, as for the morning report.

### The morning report (7:30 AM East Africa Time, every day)

What each line means:

- **Appointments today**: today's appointments that are not cancelled or
  rescheduled away.
- **Expected revenue**: the prices of those appointments added up. The price is
  saved when the appointment is booked (per person for Bridesmaids), so a later
  price change does not alter it.
- **New bookings since yesterday**: bookings made since yesterday's evening
  report (8:00 PM) for any date. A rescheduled appointment is not counted as new.
- **Cancellations**: appointments cancelled since yesterday's evening report,
  for any date.
- **Unconfirmed appointments** and **Clients to follow up**: today's clients
  who have not answered CONFIRM to a reminder. If everyone has, the list says
  "None. Every client has confirmed."
- **Busiest makeup artist**: the one with the most appointments today. If two
  are level, both are named ("Grace and Aisha — 3 appointments each").

In the template a value cannot hold line breaks, so the follow-up clients sit
on one line, separated by ";" (a long list ends "and 4 more"). **View full
report** brings the same report as a normal message with one client per line.

On a day with no appointments the two questions come as two buttons.
**Tomorrow's bookings** lists tomorrow's appointments. **Update services**
sends the link to the dashboard, where services are changed.

## How a client books

1. She says "Hi". She gets three buttons: **Book appointment**, **View my appointment**, **Help**.
2. She picks a service from a list (name, time, price in KES). For a per-person
   service she then taps how many people.
3. She picks a makeup artist, or **Any available artist**.
4. She picks a date from a list. Only days with free times are shown.
5. On a busy day she taps **Morning**, **Afternoon** or **Evening**, then picks a time.
6. First time only: she confirms her name.
7. She checks the summary and taps **Confirm booking**.
8. She gets the confirmation with a booking reference.

Under **View my appointment** she can **Reschedule** or **Cancel**. Reminders
come with **CONFIRM**, **RESCHEDULE** and **CANCEL** buttons; typing one of
those three words does the same.

### Reminders

- Every appointment gets two reminders: 24 hours before, and at 8:00 AM salon
  time on the morning of the appointment. Both are in Settings (hours before
  for the first, a clock time for the second; leave it empty to switch it off).
- Reminders are always sent as the approved template `glow_appointment_reminder`,
  because the system starts them. They cannot go out on a live number until
  Meta has approved that template.
- CONFIRM: the appointment is marked Confirmed, the salon sees "Client
  confirmed" next to it, and she gets "Thank you, [first name]. Your
  appointment is confirmed."
- RESCHEDULE starts the rescheduling steps. CANCEL asks "Are you sure you want
  to cancel this appointment?" with Yes and No.
- The 12-hour rule still applies. So after the 8:00 AM reminder, RESCHEDULE
  and CANCEL answer with the policy message and ask her to contact the salon.
- A cancelled or rescheduled booking gets no reminder; this is checked again at
  the moment of sending. Each reminder is claimed in the database before it is
  sent, so the same one is never sent twice.
- A reminder whose time has already passed when the booking is made is not sent
  (a booking made at 9:00 AM for 3:00 PM the same day gets neither).

Typed messages are only used for greetings, her name, a date, and the phone
number and booking reference under View my appointment. A typed sentence
never books, moves or cancels anything; it leads her back to the buttons.

## How double bookings are prevented

- Only times that are really free are offered.
- When she taps a time, and again when she confirms, the time is checked once more.
- The booking is saved inside a database transaction.
- The database has a rule (`no_double_booking_live`) that refuses two live
  appointments for the same makeup artist that overlap. Even if two clients
  confirm at the same instant, only one is saved. The other is told kindly and
  shown other times.
- A second tap on Confirm, or WhatsApp delivering the same message twice, does
  not create a second booking.

## The dashboard (the owner's admin area)

Open `/admin` on a phone or a computer and log in. It is built for a phone
first: large buttons, one column, nothing to pinch or zoom. Each owner logs in
to her own salon and can only see and change that salon.

| What the owner wants to do | Where |
| --- | --- |
| 1. See today's appointments | **Appointments** → **Today** |
| 2. See tomorrow's appointments | **Appointments** → **Tomorrow** |
| 3. See all upcoming appointments | **Appointments** → **All upcoming** |
| 4. Find a client by WhatsApp number or name | **Appointments** → **Find a client** |
| 5. Add an appointment by hand | **Appointments** → **+ New appointment** |
| 6. Cancel an appointment | **Cancel** on the appointment |
| 7. Reschedule an appointment | **Reschedule** on the appointment |
| 8. Mark as completed | **Completed** on the appointment |
| 9. Mark as a no-show | **No-show** on the appointment |
| 10. Add, edit or remove a service | **Services** |
| 11. Change a service price | **Services** → **Edit** |
| 12. Change how long a service takes | **Services** → **Edit** |
| 13. Add or remove a makeup artist | **Makeup artists** |
| 14. Set a makeup artist's working hours | **Makeup artists** → **Hours** |
| 15. Set the salon's opening hours | **Hours & days off** |
| 16. Block a date (public holiday or leave) | **Hours & days off** → **Block a date** |
| 17. See booking statistics | **Statistics** → **Day**, **Week** or **Month** |

Good to know:

- **Find a client** takes part of a name (2 letters or more) or part of a
  number (3 digits or more), typed any way: `0712 345 678`, `+254 712 345 678`
  or just `345678`. It shows her coming appointments first, then past ones.
- **Any other day**: on Today or Tomorrow, use the date box or the
  "Day before" and "Next day" buttons.
- A service or makeup artist that already has bookings is hidden, not deleted,
  so the old bookings stay complete.
- **Block a date** does not cancel bookings already made for that date.
  Check that day and reschedule them yourself.
- **Statistics**: "Appointments" counts those completed or still to come.
  Cancelled appointments and no-shows are counted on their own. The values are
  booked prices, because Glow Booking does not record payments. A week runs
  from Monday to Sunday. A changed appointment counts once, on its new date.
- **Settings**: salon details, the owner's WhatsApp number, booking rules and
  reminder times.

On WhatsApp the owner's number gets the two daily reports and a short menu to
ask for a report at any time. Everything else is done in the dashboard.

## Many salons (onboarding)

One Glow Booking installation serves many salons. Each salon has its own
services, prices, makeup artists, working hours, clients, appointments,
reports and WhatsApp booking number. Onboarding is manual: you add each salon
yourself. There is no public sign-up.

### Add a salon

1. Set `PLATFORM_ADMIN_PASSWORD` (a long password of your own) and restart.
2. Open `/platform` and log in with that password. This page is for you, not
   for salon owners. An owner's login does not open it.
3. Tap **+ Add a salon** and fill in:
   - Salon name, location
   - Owner name and the owner's WhatsApp number (the daily reports go there)
   - The salon's WhatsApp Business number (clients write to it), and its
     **Phone number ID** from Meta. The ID can be added later.
   - Opening hours, day by day
   - Services, with minutes and price in KES ("Per person" for group services)
   - Makeup artists, their role, and which services each one does
   - The email the owner will log in with
4. Tap **Add this salon**. The next screen shows the owner's dashboard login.
   The password is shown once, so write it down. If it is lost, use
   **New password** in the list of salons.

Either the whole salon is saved or nothing is. If something is missing or a
number is already used by another salon, the page says what to fix.

Each makeup artist starts with the salon's opening hours. Her own hours,
breaks and days off are set in the salon's dashboard (`/admin`).

The same can be done from a file, without the page:

```
npm run add-salon -- scripts/salon-example.json
```

### Connect the salon's WhatsApp number

1. In Meta, add the salon's number to your WhatsApp Business account and note
   its **Phone number ID**.
2. In `/platform`, tap **WhatsApp** on the salon and enter the Phone number ID.
3. Messages for every number go to the same webhook address
   (`https://your-address/webhook`). Glow Booking reads which number received
   the message and answers as that salon.
4. The six message templates must be approved in the WhatsApp Business account
   the number belongs to. Numbers in the same account share them.
5. A number in a different WhatsApp Business account needs its own access
   token: enter it in the same **WhatsApp** box. It must belong to the same
   Meta app, because all messages are checked with one app secret.

A salon can be switched off in the same box. It then stops answering clients
and sends no reminders or reports. Nothing is deleted.

### How salons are kept apart

- A message is matched to a salon by the WhatsApp number that received it, and
  by nothing the client types or taps.
- Every list a client sees (services, makeup artists, dates, times, her
  appointments) is read for that salon only. A tap carrying another salon's
  service, artist or appointment is refused.
- The same phone number can be a client of two salons. Each salon has its own
  client card for her, and neither sees the other's appointments.
- Two salons can never share a WhatsApp Business number or a Phone number ID.
  The database refuses it.
- The database also refuses an appointment whose client, service or makeup
  artist belongs to another salon.
- Each owner's dashboard login opens one salon. The `/platform` page lists
  salons only: no clients and no appointments.
- Booking references (GB-1001, GB-1002 ...) count up across all salons, so a
  reference is never repeated. A salon's own references can therefore skip
  numbers.

## Settings (environment variables)

See `.env.example`. Start with a file: `node --env-file=.env src/server.js`.

## Launch checklist

`LAUNCH-CHECKLIST.md` lists the 20 things checked before launch, the result of
each, and what still has to be tried with the real WhatsApp number.
Run the 20-point check: `npm run test:launch`.

## Tests

```bash
npm test                                             # built-in practice database
TEST_DATABASE_URL=postgres://... npm test            # a real PostgreSQL (it is wiped first!)
```

The tests run whole conversations, including 25 people trying to book the same
time at once, reminders, both reports and two salons side by side. They also
check the Glow Beauty Studio rules: Sundays, working hours, breaks, busy
artists and per-person bookings.

## Good to know

- Run **one** copy of the server. The scheduler is safe to run in several
  copies (each reminder and report is claimed in the database first), but the
  "one message at a time per client" queue lives in memory.
- Reports are sent in a 2-hour window after 7:30 AM and 8:00 PM. If the server
  was down at that moment, the report still goes out when it comes back within
  that window.
- A reminder that could not be sent is tried 3 times. One that is more than 3
  hours late is skipped.
- Clients can move or cancel on WhatsApp until 12 hours before the appointment
  (changeable in Settings). After that they are asked to call the salon.
- The salon's time zone is `Africa/Nairobi` (East Africa Time).
- The message log keeps what kind of message went out and whether it worked,
  not the words of the message.
- All wording lives in `src/copy.js`.

## Files

```
src/server.js            starts everything
src/schema.sql           the database tables
src/bot.js               the WhatsApp conversation
src/copy.js              every message, in one place
src/availability.js      which times are free
src/bookings.js          book, move, cancel (with the double-booking guard)
src/scheduler.js         reminders and daily reports
src/reports.js           what the reports say
src/notify.js            normal message or template, depending on the 24-hour rule
src/whatsapp/            sending to and receiving from the WhatsApp Cloud API
src/admin.js             the dashboard's API
public/admin/            the dashboard
scripts/add-salon.js     add a salon from a file (scripts/salon-example.json)
src/platform.js          the onboarding page at /platform (add and connect salons)
test/glow.test.js        the tests
```
