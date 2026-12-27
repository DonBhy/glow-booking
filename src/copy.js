// Every message a client or owner reads lives in this file, so the wording
// and tone can be changed in one place. Button titles: 20 characters or less.
import { buttons, list, text, template } from './whatsapp/client.js';
import { apptLocal } from './bookings.js';
import { addDays, fmtDay, fmtDayLong, fmtMinutes, prettyPhone, timeToMinutes } from './time.js';

export const TEMPLATES = {
  reminder: 'glow_appointment_reminder',
  update: 'glow_booking_update',
  evening: 'glow_evening_summary',
  eveningEmpty: 'glow_evening_summary_empty',
  morning: 'glow_morning_report',
  morningEmpty: 'glow_morning_report_empty',
};

// The exact wording to register with Meta for each template (see README.md).
export const TEMPLATE_DEFS = {
  glow_appointment_reminder: {
    body: 'Hi {{1}}, this is a reminder for your appointment at {{2}}.\n\nService: {{3}}\nDate: {{4}}\nTime: {{5}}\nMakeup Artist: {{6}}\nBooking reference: {{7}}\n\nPlease reply CONFIRM to confirm your appointment, RESCHEDULE to change it, or CANCEL to cancel.',
    buttons: ['CONFIRM', 'RESCHEDULE', 'CANCEL'],
  },
  glow_booking_update: {
    body: 'Hello {{1}}, here is an update from {{2}}.\n\n{{3}}\n\nService: {{4}}\nMakeup artist: {{5}}\nDate: {{6}}\nTime: {{7}}\nBooking reference: {{8}}\n\nTap the button below to see your appointment.',
    buttons: ['View my appointment'],
  },
  // The morning report: everything in one message, in the owner's format.
  glow_morning_report: {
    body: 'GOOD MORNING, {{1}}\n\nToday: {{2}}\n\nAppointments today: {{3}}\nExpected revenue: {{4}}\nNew bookings since yesterday: {{5}}\nCancellations: {{6}}\nUnconfirmed appointments: {{7}}\n\nFirst appointment:\n{{8}}\n\nBusiest makeup artist: {{9}}\n\nClients to follow up:\n{{10}}\n\nTap the button below to see this report as a list.',
    buttons: ['View full report'],
  },
  glow_morning_report_empty: {
    body: 'GOOD MORNING, {{1}}\n\nToday: {{2}}\n\nYou have no appointments booked for today.\n\nWould you like to view tomorrow’s bookings or update your services?',
    buttons: ['Tomorrow’s bookings', 'Update services'],
  },
// The evening report, in the owner's format.
  glow_evening_summary: {
    body: 'EVENING SUMMARY — {{1}}\n\n{{2}}\n\nCompleted appointments: {{3}}\nCancelled appointments: {{4}}\nNo-shows: {{5}}\nRevenue booked today: {{6}}\n\nTop service: {{7}}\nBest-performing makeup artist: {{8}}\n\nTomorrow: {{9}}\nExpected revenue: {{10}}\n\nClients to follow up:\n{{11}}\n\nTap the button below to see this report as a list.',
    buttons: ['View full report'],
  },
  glow_evening_summary_empty: {
    body: 'EVENING SUMMARY — {{1}}\n\n{{2}}\n\nNo appointments were completed today.\n\nTomorrow: {{3}}\nExpected revenue: {{4}}\n\nTap the button below to see tomorrow’s bookings.',
    buttons: ['Tomorrow’s bookings'],
  },
};

// Shows a template message the way the person will read it (used by the simulator).
export function renderTemplate(payload) {
  const def = TEMPLATE_DEFS[payload.template.name];
  if (!def) return null;
  const comps = payload.template.components;
  const params = comps.find((c) => c.type === 'body')?.parameters.map((x) => x.text) || [];
  return {
    body: def.body.replace(/\{\{(\d+)\}\}/g, (m, i) => params[Number(i) - 1] ?? m),
    buttons: comps.filter((c) => c.type === 'button').map((c) => ({ id: c.parameters[0].payload, title: def.buttons[Number(c.index)] })),
  };
}

const first = (name) => (name || '').trim().split(/\s+/)[0] || '';
const hello = (name) => (first(name) ? `Hello ${first(name)}` : 'Hello');
const money = (kes) => `KES ${Number(kes).toLocaleString('en-KE')}`;
const price = (s) => (s.price_kes ? `${money(s.price_kes)}${s.per_person ? ' per person' : ''}` : '');
// 45 -> "45 min", 90 -> "1 hr 30 min", 240 -> "4 hrs"
export const fmtDuration = (min) => {
  const h = Math.floor(min / 60), m = min % 60;
  return [h ? `${h} ${h === 1 ? 'hr' : 'hrs'}` : '', m ? `${m} min` : ''].filter(Boolean).join(' ');
};
const peopleWord = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;
// The service as shown in a booking, for example "Bridesmaids Makeup (3 people)".
export const serviceLabel = (a) => (a.per_person ? `${a.service_name} (${peopleWord(a.people)})` : a.service_name);
const callUs = (salon) => (salon.contact_phone ? ` on ${salon.contact_phone}` : '');

export function apptLines(salon, a, { ref = true, where = false } = {}) {
  const { dateStr, minutes } = apptLocal(salon, a);
  const out = [
    `*Service:* ${serviceLabel(a)}`,
    `*Makeup artist:* ${a.artist_name}`,
    `*Date:* ${fmtDayLong(dateStr)}`,
    `*Time:* ${fmtMinutes(minutes)}`,
  ];
  if (ref) out.push(`*Booking reference:* ${a.ref}`);
  if (where && salon.address) out.push(`*Where:* ${salon.address}`);
  return out.join('\n');
}

// ---- main menu ----
export const menu = (salon, name, intro) => buttons(
  intro || `${hello(name)} ✨\nWelcome to *${salon.name}*.\n\nHow may we help you today?`,
  [{ id: 'book', title: 'Book appointment' }, { id: 'mine', title: 'View my appointment' }, { id: 'help', title: 'Help' }]);

export const pleaseTap = (salon) => menu(salon, '',
  'Thank you for your message 🤍\n\nTo help you quickly, please tap one of the options below.');

export const oops = (salon) => buttons(
  `We are so sorry, something went wrong on our side. Please try again${salon.contact_phone ? `, or call us on ${salon.contact_phone}` : ''}.`,
  [{ id: 'menu', title: 'Main menu' }]);

export const startAgain = () => buttons(
  'That option is no longer open. Let us start again.',
  [{ id: 'book', title: 'Book appointment' }, { id: 'mine', title: 'View my appointment' }]);

export function help(salon, hoursLines) {
  const parts = [`*${salon.name}*`];
  if (salon.address) parts.push(`📍 ${salon.address}`);
  if (salon.contact_phone) parts.push(`📞 ${salon.contact_phone}`);
  if (hoursLines.length) parts.push(`\n*Opening hours*\n${hoursLines.join('\n')}`);
  parts.push('\nYou can book, move or cancel an appointment right here on WhatsApp.');
  return buttons(parts.join('\n'), [{ id: 'book', title: 'Book appointment' }, { id: 'mine', title: 'View my appointment' }]);
}

// ---- booking steps ----
export const chooseService = (services, more) => list(
  'Lovely. Which service would you like?\n\nTap *View services* to choose.',
  'View services',
  [
    ...services.map((s) => {
      // WhatsApp list titles hold 24 letters. A longer name uses its short
      // name as the title, and the full name goes in the line below.
      const title = s.name.length <= 24 ? s.name : (s.short_name || s.name);
      const details = [fmtDuration(s.duration_minutes) + (s.per_person ? ' per person' : ''), price(s)].filter(Boolean).join(' · ');
      return { id: `svc:${s.id}`, title, description: title === s.name ? details : `${s.name} · ${details}` };
    }),
    ...(more !== null ? [{ id: `svcs:${more}`, title: 'More services' }] : []),
  ]);

export const choosePeople = (service, max) => list(
  `*${service.name}* is a beautiful choice.\n\nHow many people shall we book for?${max < 9 ? `\n\nFor a group of more than ${max}, please contact us and we will arrange it for you.` : ''}`,
  'Choose number',
  Array.from({ length: Math.min(max, 10) }, (_, i) => ({
    id: `ppl:${i + 1}`, title: peopleWord(i + 1),
    description: [fmtDuration(service.duration_minutes * (i + 1)), service.price_kes ? money(service.price_kes * (i + 1)) : ''].filter(Boolean).join(' · '),
  })));

export const noServices = (salon) => text(
  `Online booking is not open at the moment. Please contact us${callUs(salon)} and we will be glad to help.`);

export const chooseArtist = (service, artists) => list(
  `*${service.name}* is a beautiful choice.\n\nWho would you like to do your makeup?`,
  'Choose artist',
  [
    { id: 'art:any', title: 'Any available artist', description: 'We will choose a wonderful artist who is free' },
    ...artists.map((a) => ({ id: `art:${a.id}`, title: a.name, description: a.role || undefined })),
  ]);

export const chooseDate = (dates, more, today, moving, note = '', others = false) => list(
  (moving
    ? 'No problem. Which new day would you like?\n\nTap *Choose date* to see open days.'
    : 'Which day works best for you?\n\nTap *Choose date* to see open days.') + (note ? `\n\n${note}` : ''),
  'Choose date',
  [
    ...dates.map((d) => ({
      id: `date:${d}`, title: fmtDay(d),
      description: d === today ? 'Today' : d === addDays(today, 1) ? 'Tomorrow' : undefined,
    })),
    ...(more !== null ? [{ id: `dates:${more}`, title: 'More dates' }] : []),
    ...(others ? [{ id: 'others', title: 'Other makeup artists', description: 'See the days of another makeup artist' }] : []),
  ]);

export const noDates = (salon) => buttons(
  `We are fully booked for the next ${salon.booking_days_ahead} days for this choice.\n\nYou may try another makeup artist or service${salon.contact_phone ? `, or call us on ${salon.contact_phone}` : ''}.`,
  [{ id: 'book', title: 'Start again' }, { id: 'menu', title: 'Main menu' }]);

export const chooseTime = (dateStr, slots, more) => list(
  `Here are the open times on *${fmtDayLong(dateStr)}*.\n\nTap *Choose time* to pick one.`,
  'Choose time',
  [
    ...slots.map((s) => ({ id: `time:${s.minutes}`, title: fmtMinutes(s.minutes) })),
    ...(more !== null ? [{ id: `times:${more}`, title: 'More times' }] : []),
    { id: 'dates:0', title: 'Another date' },
  ]);

const PARTS = { m: 'Morning', a: 'Afternoon', e: 'Evening' };
export const choosePart = (dateStr, parts) => buttons(
  `*${fmtDayLong(dateStr)}*\n\nWhat time of day would you like?`,
  parts.map((p) => ({ id: `part:${p}`, title: PARTS[p] })));

export const dayNowFull = () => text('That day has just filled up. Please choose another day.');
export const closedThatDay = (dateStr) => text(`We are closed on ${fmtDayLong(dateStr)}. Please choose another day.`);
export const datePassed = () => text('That date has already passed. Please choose another day.');
// The exact wording of the limit on how far ahead clients can book.
export const tooFarText = (salon) => `We currently accept bookings up to ${salon.booking_days_ahead} days in advance.`;
export const tooFar = (salon) => text(tooFarText(salon));

// Why a chosen time cannot be booked, in simple words.
const WHY = {
  closed: 'We are closed on that day.',
  outside_hours: 'That time is outside our working hours.',
  artist_off: 'The makeup artist is not working on that day.',
  no_fit: 'That time is too close to closing time for this service.',
  break: 'The makeup artist is on a break at that time.',
  busy: 'So sorry, that time has just been taken.',
  past: 'That time has already passed.',
  artist_service: 'That makeup artist does not offer this service.',
};
// An unavailable time: say why, and offer the next three closest times as buttons.
export const timeUnavailable = (reason, next) => (next.length
  ? buttons(
    `${WHY[reason] || 'So sorry, that time is not available.'}\n\n${next.length === 3 ? 'Here are the next three closest available times:' : next.length === 1 ? 'Here is the next closest available time:' : 'Here are the next closest available times:'}\n\nTap one to choose it, or reply *menu* to start again.`,
    next.map((s) => ({ id: `slot:${s.dateStr}:${s.minutes}`, title: `${fmtDay(s.dateStr).replace(',', '')}, ${fmtMinutes(s.minutes)}` })))
  : text(WHY[reason] || 'So sorry, that time is not available.'));

export const askName = (profileName) => {
  const body = 'Almost done. What name shall we put on the booking?';
  const p = (profileName || '').trim();
  return p
    ? buttons(`${body}\n\nTap the button to use *${p}*, or type another name.`,
      [{ id: 'name_ok', title: `Use ${p}` }])
    : text(`${body}\n\nPlease type your name.`);
};
export const badName = () => text('Please type your name using letters, for example *Wanjiru Kamau*.');

export const summary = (d) => buttons(
  `${d.moving ? 'Please check your new time:' : 'Please check your booking:'}\n\n*Service:* ${d.service}\n*Makeup artist:* ${d.artist}\n*Date:* ${fmtDayLong(d.dateStr)}\n*Time:* ${fmtMinutes(d.minutes)}\n*Name:* ${d.name}\n\n${d.moving ? 'Shall we move your appointment?' : 'Shall we confirm it?'}`,
  [
    { id: 'confirm', title: d.moving ? 'Confirm change' : 'Confirm booking' },
    { id: 'change', title: 'Choose again' },
    { id: 'abort', title: d.moving ? 'Keep old time' : 'Cancel' },
  ]);

export const aborted = (salon, moving) => menu(salon, '',
  moving ? 'No problem. Your appointment stays as it was 🤍' : 'No problem. Nothing has been booked.\n\nIs there anything else we can help you with?');

export const confirmed = (salon, a) => buttons(
  `Your appointment is confirmed 🤍\n\n${apptLines(salon, a, { where: true })}\n\nWe will send you a reminder before your appointment. ${policyText(salon)}\n\nWe look forward to seeing you, ${first(a.client_name) || 'lovely'}.`,
  [{ id: 'mine', title: 'View my appointment' }, { id: 'menu', title: 'Main menu' }]);

export const moved = (salon, a) => buttons(
  `All done. Your appointment has been rescheduled ✨\n\nYour new appointment is confirmed:\n\n${apptLines(salon, a, { where: true })}\n\n${a.old_ref ? `This replaces your old booking ${a.old_ref}.\n\n` : ''}We will send you a reminder before your appointment.\n\n${policyText(salon)}`,
  [{ id: 'mine', title: 'View my appointment' }, { id: 'menu', title: 'Main menu' }]);

// The same makeup artist cannot be kept: offer the others who do this service.
export const otherArtists = (name, artists, noFreeDays) => list(
  `${noFreeDays ? `${name} has no free days for this service at the moment.` : 'Of course.'}\n\nThese makeup artists are also available. Who would you like?`,
  'Choose artist',
  [
    ...(artists.length > 1 ? [{ id: 'art:any', title: 'Any available artist', description: 'We will choose a wonderful artist who is free' }] : []),
    ...artists.map((x) => ({ id: `art:${x.id}`, title: x.name, description: x.role || undefined })),
  ]);

// ---- view my appointment ----
// The exact cancellation policy wording, with the salon's own number of hours.
export function policyText(salon) {
  const hours = Math.round(salon.change_notice_minutes / 60 * 10) / 10;
  return `You can cancel or reschedule up to ${hours} ${hours === 1 ? 'hour' : 'hours'} before your appointment. For late cancellations, please contact the salon directly.`;
}

const NUMBER_BUTTONS = [{ id: 'num_me', title: 'Use this number' }, { id: 'menu', title: 'Back to main menu' }];
export const askNumber = () => buttons(
  'Please type the WhatsApp number you used to make the booking.\n\nFor example: 0712 345 678\n\nIf it is the number you are chatting from now, simply tap the button below.',
  NUMBER_BUTTONS);

export const badNumber = () => buttons(
  'Sorry, that does not look like a phone number. Please type it like this: 0712 345 678', NUMBER_BUTTONS);

// A booking made with a different number: one more check keeps other people's bookings safe.
export const askRef = (waId) => buttons(
  `Thank you. ${prettyPhone(waId)} is a different number from the one you are chatting from.\n\nTo keep every booking safe, please type the booking reference of your appointment. You will find it in your confirmation message, for example GB-1001.`,
  [{ id: 'menu', title: 'Back to main menu' }]);

export const refWrong = () => buttons(
  'Sorry, we could not match that booking reference to that number. Please check it and type it again, for example GB-1001.',
  [{ id: 'menu', title: 'Back to main menu' }]);

export const refGiveUp = (salon) => buttons(
  `We could not match the booking reference. Please contact the salon${callUs(salon)} and we will be glad to help.`,
  [{ id: 'menu', title: 'Back to main menu' }]);

export const noBookings = (waId) => buttons(
  `We could not find any upcoming appointments${waId ? ` for ${prettyPhone(waId)}` : ''}.\n\nWould you like to book one?`,
  [{ id: 'book', title: 'Book appointment' }, { id: 'menu', title: 'Back to main menu' }]);

export const bookingsIntro = (n, waId) => text(`We found ${n} upcoming appointments for ${prettyPhone(waId)}. Here they are:`);

const STATUS_WORD = { confirmed: 'Confirmed', cancelled: 'Cancelled', rescheduled: 'Rescheduled', completed: 'Completed', no_show: 'No-show' };

// One appointment with all its details. When it is too close to change, only
// the way back to the menu is offered.
export const bookingDetail = (salon, a, canChange = true) => {
  const { dateStr, minutes } = apptLocal(salon, a);
  const lines = [
    `*Booking reference:* ${a.ref}`,
    `*Service:* ${serviceLabel(a)}`,
    `*Date:* ${fmtDayLong(dateStr)}`,
    `*Time:* ${fmtMinutes(minutes)}`,
    `*Makeup artist:* ${a.artist_name}`,
    `*Status:* ${STATUS_WORD[a.status] || a.status}`,
  ].join('\n');
  return buttons(
    `*Your appointment*\n\n${lines}\n\n${policyText(salon)}${canChange ? '' : `\n\nThis appointment is now too close to change here.${salon.contact_phone ? ` Please call us${callUs(salon)}.` : ''}`}`,
    canChange
      ? [{ id: `resched:${a.id}`, title: 'Reschedule' }, { id: `cancel:${a.id}`, title: 'Cancel' }, { id: 'menu', title: 'Back to main menu' }]
      : [{ id: 'menu', title: 'Back to main menu' }]);
};

export const notFound = () => buttons(
  'We could not find that appointment. It may have been changed or cancelled already.',
  [{ id: 'mine', title: 'View my appointment' }, { id: 'menu', title: 'Back to main menu' }]);

export const tooLate = (salon) => buttons(
  `${policyText(salon)}${salon.contact_phone ? `\n\nPlease call us${callUs(salon)} and we will be glad to help.` : ''}`,
  [{ id: 'menu', title: 'Back to main menu' }]);

export const confirmCancel = (salon, a) => buttons(
  `Are you sure you want to cancel this appointment?\n\n${apptLines(salon, a)}`,
  [{ id: `cancel_yes:${a.id}`, title: 'Yes' }, { id: 'keep', title: 'No' }]);

export const kept = () => buttons('Wonderful, your appointment stays as it is 🤍',
  [{ id: 'mine', title: 'View my appointment' }, { id: 'menu', title: 'Back to main menu' }]);

export const cancelled = (salon, a) => buttons(
  `Your appointment has been cancelled.\n\n${apptLines(salon, a)}\n*Status:* Cancelled\n\nThe time is now free for another client. We hope to welcome you again soon 🤍`,
  [{ id: 'book', title: 'Book appointment' }, { id: 'menu', title: 'Back to main menu' }]);

// Her reply to CONFIRM, in the exact words asked for.
export const confirmedByClient = (a) => text(
  `Thank you${first(a.client_name) ? `, ${first(a.client_name)}` : ''}. Your appointment is confirmed.`);

// ---- reminders: always the approved template (the system starts these messages) ----
// The three buttons do the same as typing CONFIRM, RESCHEDULE or CANCEL.
export const reminderTemplate = (salon, a) => {
  const { dateStr, minutes } = apptLocal(salon, a);
  return template(TEMPLATES.reminder,
    [first(a.client_name) || 'there', salon.name, serviceLabel(a), fmtDayLong(dateStr), fmtMinutes(minutes), a.artist_name, a.ref],
    [`rem_ok:${a.id}`, `resched:${a.id}`, `cancel:${a.id}`]);
};

const UPDATE_LINE = {
  confirmed: 'Your appointment is confirmed.',
  moved: 'Your appointment has been moved to a new time.',
  cancelled: 'Your appointment has been cancelled. Please contact us if you would like a new time.',
};

export const updateBySalon = (salon, a, what) => buttons(
  `${hello(a.client_name)}, here is an update from *${salon.name}*.\n\n${UPDATE_LINE[what]}\n\n${apptLines(salon, a, { where: what !== 'cancelled' })}`,
  [{ id: 'mine', title: 'View my appointment' }]);

export const updateTemplate = (salon, a, what) => {
  const { dateStr, minutes } = apptLocal(salon, a);
  return template(TEMPLATES.update,
    [first(a.client_name) || 'there', salon.name, UPDATE_LINE[what], serviceLabel(a), a.artist_name,
      fmtDayLong(dateStr), fmtMinutes(minutes), a.ref],
    ['mine']);
};

// ---- owner ----
export const ownerMenu = (salon, dashboardUrl) => buttons(
  `${hello(salon.owner_name)} ✨\nThis is your *${salon.name}* booking line.\n\nYour reports arrive every day at ${fmtMinutes(timeToMinutes(salon.morning_report_time))} and ${fmtMinutes(timeToMinutes(salon.evening_report_time))}. You can also ask for one now.${dashboardUrl ? `\n\nManage bookings: ${dashboardUrl}` : ''}`,
  [{ id: 'report:morning', title: "Today's schedule" }, { id: 'report:evening', title: 'Evening summary' }]);

const EMPTY_DAY_BUTTONS = (dateStr) => [
  { id: `daylist:${addDays(dateStr, 1)}`, title: 'Tomorrow’s bookings' },
  { id: 'services', title: 'Update services' },
];

// Morning report with no appointments: the two questions become two buttons.
export const morningEmpty = (report, dateStr) => buttons(report.text, EMPTY_DAY_BUTTONS(dateStr));

// Outside WhatsApp's 24-hour window the same report goes out as an approved template.
// A template value cannot hold line breaks, so the follow-up list sits on one line.
export function morningTemplate(salon, report, dateStr) {
  const f = report.facts;
  const name = salon.name.toUpperCase();
  if (report.empty) return template(TEMPLATES.morningEmpty, [name, f.today], EMPTY_DAY_BUTTONS(dateStr).map((b) => b.id));
  return template(TEMPLATES.morning,
    [name, f.today, f.total, f.revenue, f.made, f.cancelled, f.unconfirmed, f.first, f.busiest,
      oneLine(f.followUp, 'None. Every client has confirmed.')],
    [`report:morning:${dateStr}`]);
}

export const textMessage = (body) => text(body);

export const servicesHelp = (dashboardUrl) => text(dashboardUrl
  ? `You can add, change or switch off services in your dashboard, under Services:\n${dashboardUrl}`
  : 'You can add, change or switch off services in your dashboard, under Services.');

// One line for a template value: "a; b; and 3 more".
function oneLine(items, none) {
  if (!items.length) return none;
  let shown = items.length;
  const join = (n) => items.slice(0, n).join('; ') + (n < items.length ? `; and ${items.length - n} more` : '');
  while (shown > 1 && join(shown).length > 280) shown--;
  return join(shown);
}

export function eveningTemplate(salon, report, dateStr) {
  const f = report.facts;
  const name = salon.name.toUpperCase();
  if (report.empty) return template(TEMPLATES.eveningEmpty, [name, f.today, f.tomorrow, f.tomorrowRevenue], [`daylist:${f.tomorrowStr}`]);
  return template(TEMPLATES.evening,
    [name, f.today, f.completed, f.cancelled, f.noShow, f.revenue, f.topService, f.bestArtist, f.tomorrow, f.tomorrowRevenue,
      oneLine(f.followUp, 'None.')],
    [`report:evening:${dateStr}`]);
}

export const phoneLabel = prettyPhone;
