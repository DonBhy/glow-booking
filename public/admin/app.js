// Glow Booking owner dashboard. Plain JavaScript, no build step.
// All text from clients is put on the page as text, never as HTML.
(() => {
  const app = document.getElementById('app');
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const state = { me: null, tab: 'appointments', date: null, sim: { as: 'client', from: '0712 345 678', name: 'Mary Wambui', sent: [] } };

  // ---- small helpers ----
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'disabled' || k === 'selected') el[k] = Boolean(v);
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  async function api(method, path, body) {
    const res = await fetch(`/api${path}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin',
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/login') { state.me = null; render(); throw new Error('Please log in'); }
    if (!res.ok) throw new Error(json.error || 'Something went wrong. Please try again.');
    return json;
  }
  let toastTimer;
  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
  }
  const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };
  const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const longDate = (d) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  const clock = (t) => { const [hh, mm] = t.split(':').map(Number); return `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`; };
  const kes = (n) => (n === null || n === undefined ? '' : `KES ${Number(n).toLocaleString('en-KE')}`);
  const dur = (min) => { const hh = Math.floor(min / 60), mm = min % 60; return [hh ? `${hh} ${hh === 1 ? 'hr' : 'hrs'}` : '', mm ? `${mm} min` : ''].filter(Boolean).join(' '); };
  const svcLine = (s) => [dur(s.duration_minutes) + (s.per_person ? ' per person' : ''), s.price_kes === null ? '' : kes(s.price_kes) + (s.per_person ? ' per person' : '')].filter(Boolean).join(' · ');

  // A pop-up form. build(body, close) fills it in; onSave returns when done.
  function dialog(title, build, onSave, saveLabel = 'Save') {
    const err = h('div', { class: 'err' });
    const body = h('div', {});
    const d = h('dialog', {});
    const close = () => { d.close(); d.remove(); };
    const save = onSave && h('button', { onclick: async () => {
      save.disabled = true; err.textContent = '';
      try { await onSave(); close(); } catch (e) { err.textContent = e.message; } finally { save.disabled = false; }
    } }, saveLabel);
    d.append(h('div', { class: 'inner' }, h('h3', {}, title), body, err,
      h('div', { class: 'foot' }, h('button', { class: 'ghost', onclick: close }, onSave ? 'Close' : 'Done'), save)));
    document.body.append(d);
    build(body, close);
    d.showModal();
    return d;
  }
  const field = (label, input) => h('label', {}, label, input);

  // ---- login ----
  function loginView() {
    const email = h('input', { type: 'email', autocomplete: 'username' });
    const pass = h('input', { type: 'password', autocomplete: 'current-password' });
    const err = h('div', { class: 'err' });
    const go = async () => {
      err.textContent = '';
      try { await api('POST', '/login', { email: email.value, password: pass.value }); await start(); }
      catch (e) { err.textContent = e.message; }
    };
    pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    return h('div', { class: 'login' },
      h('div', { class: 'brand' }, 'Glow ', h('span', {}, 'Booking')),
      h('p', { class: 'muted' }, 'Appointments for your makeup salon'),
      h('div', { class: 'card' }, field('Email', email), field('Password', pass), err, h('button', { onclick: go }, 'Log in')));
  }

  // ---- shell ----
  const TABS = [['appointments', 'Appointments'], ['stats', 'Statistics'], ['services', 'Services'], ['artists', 'Makeup artists'],
    ['hours', 'Hours & days off'], ['settings', 'Settings'], ['sim', 'Try it']];
  async function render() {
    app.replaceChildren();
    if (!state.me) { app.append(loginView()); return; }
    const main = h('main', {});
    app.append(
      h('div', { class: 'top' },
        h('div', { class: 'brand' }, 'Glow ', h('span', {}, 'Booking')),
        h('div', { class: 'salon' }, state.me.salon.name),
        h('button', { class: 'tiny', onclick: guard(async () => { await api('POST', '/logout'); state.me = null; render(); }) }, 'Log out')),
      state.me.mock && h('div', { class: 'banner' }, 'Practice mode: no real WhatsApp messages are sent. Use "Try it" to chat as a client.'),
      h('div', { class: 'tabs' }, TABS.filter(([id]) => id !== 'sim' || state.me.mock).map(([id, label]) =>
        h('button', { class: state.tab === id ? 'on' : '', onclick: () => { state.tab = id; render(); } }, label))),
      main);
    // On a phone the row of tabs scrolls sideways: keep the open tab in sight.
    app.querySelector('.tabs button.on')?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
    try { await VIEWS[state.tab](main); } catch (e) { main.replaceChildren(h('div', { class: 'empty' }, e.message)); }
  }

  // ---- appointments ----
  const STATUS = { confirmed: ['Confirmed', ''], rescheduled: ['Rescheduled', ''], completed: ['Completed', 'ok'], no_show: ['No-show', 'warn'], cancelled: ['Cancelled', 'bad'] };
  const shortDate = (d) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  function apptCard(a) {
    const [label, cls] = STATUS[a.status];
    const setStatus = (status) => guard(async () => { await api('POST', `/appointments/${a.id}/status`, { status }); render(); });
    return h('div', { class: `card appt row ${a.status}` },
      h('div', { class: 'time' }, a.time, h('small', {}, `to ${a.ends}`)),
      h('div', { class: 'grow' },
        h('div', { class: 'who' }, a.client, ' ', h('span', { class: `badge ${cls}` }, label),
          a.client_confirmed && a.open && h('span', { class: 'badge ok' }, 'Client confirmed ✓')),
        h('div', {}, `${a.service} with ${a.artist}`),
        h('div', { class: 'muted small' }, h('a', { href: `https://wa.me/${a.phone}`, target: '_blank', rel: 'noopener' }, `+${a.phone}`),
          ` · ${a.ref} · ${a.source === 'dashboard' ? 'added by salon' : 'booked on WhatsApp'} · reminder sent: ${a.reminder_sent ? 'Yes' : 'No'}`)),
      h('div', { class: 'actions' },
        a.open && [
          h('button', { class: 'ghost tiny', onclick: setStatus('completed') }, 'Completed'),
          h('button', { class: 'ghost tiny', onclick: setStatus('no_show') }, 'No-show'),
          h('button', { class: 'ghost tiny', onclick: () => moveAppointment(a) }, 'Reschedule'),
          h('button', { class: 'danger tiny', onclick: () => cancelAppointment(a) }, 'Cancel')],
        a.status === 'completed' && h('button', { class: 'ghost tiny', onclick: setStatus('no_show') }, 'No-show'),
        a.status === 'no_show' && h('button', { class: 'ghost tiny', onclick: setStatus('completed') }, 'Completed'),
        (a.status === 'completed' || a.status === 'no_show') && h('button', { class: 'ghost tiny', onclick: setStatus('confirmed') }, 'Undo')));
  }
  // A list of appointments under a heading for each day.
  function groupedByDay(main, list) {
    let day = '';
    for (const a of list) {
      if (a.date !== day) { day = a.date; main.append(h('h3', { class: 'dayhead' }, day === state.me.today ? `Today · ${shortDate(day)}` : shortDate(day))); }
      main.append(apptCard(a));
    }
  }

  async function appointmentsView(main) {
    const today = state.me.today, tomorrow = addDays(today, 1);
    const mode = state.mode || 'day';
    const date = state.date;
    const go = (d) => { state.mode = 'day'; state.date = d; render(); };
    const chip = (label, on, click) => h('button', { class: `chip${on ? ' on' : ''}`, onclick: click }, label);
    main.append(
      h('div', { class: 'head' },
        h('h2', {}, 'Appointments'),
        h('button', { class: 'big', onclick: () => newAppointment() }, '+ New appointment')),
      h('div', { class: 'chips' },
        chip('Today', mode === 'day' && date === today, () => go(today)),
        chip('Tomorrow', mode === 'day' && date === tomorrow, () => go(tomorrow)),
        chip('All upcoming', mode === 'upcoming', () => { state.mode = 'upcoming'; render(); }),
        chip('Find a client', mode === 'search', () => { state.mode = 'search'; render(); })));

    if (mode === 'upcoming') {
      const list = await api('GET', '/appointments?view=upcoming');
      main.append(h('p', { class: 'muted' }, list.length ? `${list.length} ${list.length === 1 ? 'appointment' : 'appointments'} still to come.` : ''));
      if (!list.length) main.append(h('div', { class: 'card empty' }, 'There are no upcoming appointments.'));
      groupedByDay(main, list);
      return;
    }
    if (mode === 'search') {
      const box = h('input', { type: 'search', value: state.search || '', placeholder: 'Name or WhatsApp number', 'aria-label': 'Name or WhatsApp number', enterkeyhint: 'search' });
      const run = () => { state.search = box.value.trim(); render(); };
      box.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
      main.append(h('div', { class: 'card searchbar' }, box, h('button', { onclick: run }, 'Search')));
      if (!state.search) { main.append(h('div', { class: 'card empty' }, 'Type part of a client’s name or her WhatsApp number, then tap Search.')); return; }
      const list = await api('GET', `/appointments?search=${encodeURIComponent(state.search)}`);
      if (!list.length) { main.append(h('div', { class: 'card empty' }, `No client found for "${state.search}". Type at least 2 letters of the name, or 3 digits of the number.`)); return; }
      const people = new Map();
      for (const a of list) { if (!people.has(a.phone)) people.set(a.phone, []); people.get(a.phone).push(a); }
      for (const [phone, appts] of people) {
        main.append(h('h3', { class: 'dayhead' }, `${appts[0].client} · +${phone}`),
          h('p', { class: 'muted small' }, `${appts.length} ${appts.length === 1 ? 'appointment' : 'appointments'}`));
        for (const a of appts) {
          const card = apptCard(a);
          card.querySelector('.time').prepend(h('small', { class: 'on-day' }, shortDate(a.date)));
          main.append(card);
        }
      }
      return;
    }

    const list = await api('GET', `/appointments?date=${date}`);
    const live = list.filter((a) => a.status !== 'cancelled' && a.status !== 'rescheduled');
    const picker = h('input', { type: 'date', value: date, 'aria-label': 'Date', onchange: (e) => e.target.value && go(e.target.value) });
    main.append(
      h('div', { class: 'card datebar' },
        h('button', { class: 'ghost tiny', onclick: () => go(addDays(date, -1)) }, '‹ Day before'), picker,
        h('button', { class: 'ghost tiny', onclick: () => go(addDays(date, 1)) }, 'Next day ›')),
      h('div', { class: 'muted', style: 'margin-bottom:12px' }, date === today ? `Today · ${longDate(date)}` : date === tomorrow ? `Tomorrow · ${longDate(date)}` : longDate(date)),
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('b', {}, live.length), 'Appointments'),
        h('div', { class: 'stat' }, h('b', {}, live.filter((a) => a.client_confirmed).length), 'Confirmed by client'),
        h('div', { class: 'stat' }, h('b', {}, list.length - live.length), 'Cancelled or moved')));
    if (!list.length) main.append(h('div', { class: 'card empty' }, 'No appointments on this day.'));
    for (const a of list) main.append(apptCard(a));
    main.append(h('div', { class: 'actions', style: 'margin-top:18px' },
      h('button', { class: 'ghost', onclick: () => showReport('morning') }, 'Morning report'),
      h('button', { class: 'ghost', onclick: () => showReport('evening') }, 'Evening report'),
      h('a', { class: 'btn ghost', href: '/api/bookings.csv', download: 'glow-bookings.csv' }, 'Download all bookings')));
  }

  // ---- statistics ----
  async function statsView(main) {
    const period = state.statsPeriod || 'day';
    const date = state.statsDate || state.me.today;
    const s = await api('GET', `/stats?period=${period}&date=${date}`);
    const set = (p, d) => { state.statsPeriod = p; state.statsDate = d; render(); };
    const step = period === 'day' ? 1 : period === 'week' ? 7 : 0;
    const shift = (n) => {
      if (step) return addDays(date, n * step);
      const x = new Date(`${s.first}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + n); return x.toISOString().slice(0, 10);
    };
    const month = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${s.first}T00:00:00Z`));
    const title = period === 'day' ? longDate(s.first) : period === 'week' ? `${shortDate(s.first)} to ${shortDate(s.last)}` : month;
    const chip = (label, p) => h('button', { class: `chip${period === p ? ' on' : ''}`, onclick: () => set(p, state.me.today) }, label);
    const stat = (n, label) => h('div', { class: 'stat' }, h('b', {}, n), label);
    const table = (heading, rows) => h('div', { class: 'card' }, h('h3', { style: 'margin-bottom:10px' }, heading),
      rows.length ? rows.map((r) => h('div', { class: 'line' }, h('span', { class: 'grow' }, r.name),
        h('span', {}, `${r.appointments} ${r.appointments === 1 ? 'appointment' : 'appointments'}`), h('span', { class: 'muted amount' }, kes(r.value_kes))))
        : h('div', { class: 'muted' }, 'Nothing yet.'));
    main.append(
      h('div', { class: 'head' }, h('h2', {}, 'Statistics')),
      h('div', { class: 'chips' }, chip('Day', 'day'), chip('Week', 'week'), chip('Month', 'month')),
      h('div', { class: 'card datebar' },
        h('button', { class: 'ghost tiny', onclick: () => set(period, shift(-1)) }, '‹ Before'),
        h('b', { class: 'grow center' }, title),
        h('button', { class: 'ghost tiny', onclick: () => set(period, shift(1)) }, 'Next ›')),
      h('div', { class: 'stats' },
        stat(s.appointments, 'Appointments'), stat(s.completed, 'Completed'), stat(s.coming, 'Still to come'),
        stat(s.cancelled, 'Cancelled'), stat(s.no_shows, 'No-shows'), stat(s.clients, 'Clients'),
        stat(s.bookings_made, period === 'day' ? 'Bookings made this day' : `Bookings made this ${period}`)),
      h('div', { class: 'stats' },
        stat(kes(s.value_completed_kes), 'Value of completed appointments'),
        stat(kes(s.value_coming_kes), 'Value of appointments still to come')),
      period === 'day' ? '' : h('div', { class: 'card' }, h('b', {}, 'Busiest day: '),
        s.busiest_day ? `${shortDate(s.busiest_day.date)} (${s.busiest_day.appointments} ${s.busiest_day.appointments === 1 ? 'appointment' : 'appointments'})` : 'none yet'),
      table('Services', s.services), table('Makeup artists', s.artists),
      h('p', { class: 'muted small' }, 'Cancelled appointments and no-shows are counted on their own and are not part of "Appointments" or the values. Values are the booked prices; Glow Booking does not record payments. A week runs from Monday to Sunday.'));
  }

  async function showReport(kind) {
    const r = await api('GET', `/reports/preview?kind=${kind}&date=${state.date}`).catch((e) => ({ text: e.message }));
    dialog(kind === 'morning' ? 'Morning report' : 'Evening report', (body) => body.append(
      h('pre', { class: 'report' }, r.text),
      h('p', { class: 'muted small' }, `This is what is sent to your WhatsApp at ${clock(kind === 'morning' ? state.me.salon.morning_report_time : state.me.salon.evening_report_time)} East Africa Time.`)));
  }

  // Date + time pickers that only offer free times.
  function slotPicker(query, startDate) {
    const date = h('input', { type: 'date', value: startDate, min: state.me.today });
    const time = h('select', {});
    const load = guard(async () => {
      time.replaceChildren(h('option', { value: '' }, 'Loading…'));
      const q = query();
      if (!q) { time.replaceChildren(h('option', { value: '' }, 'Choose a service first')); return; }
      const slots = await api('GET', `/slots?date=${date.value}&${q}`);
      time.replaceChildren(...(slots.length
        ? slots.map((s) => h('option', { value: s.minutes }, s.label))
        : [h('option', { value: '' }, 'No free times on this day')]));
    });
    date.addEventListener('change', load);
    return { date, time, load };
  }
  const notifyBox = (text) => h('input', { type: 'checkbox', checked: true, 'data-label': text });
  const whatsappNote = (w) => (w.sent ? ' The client has been told on WhatsApp.' : w.error ? ` WhatsApp message not sent: ${w.error}` : '');

  async function newAppointment() {
    const [services, artists] = await Promise.all([api('GET', '/services'), api('GET', '/artists')]);
    const name = h('input', {}), phone = h('input', { inputmode: 'tel', placeholder: '0712 345 678' });
    const service = h('select', {}, h('option', { value: '' }, 'Choose…'),
      services.filter((s) => s.active).map((s) => h('option', { value: s.id }, `${s.name} (${svcLine(s)})`)));
    const people = h('input', { type: 'number', min: 1, max: 20, value: 1 });
    const peopleField = field('Number of people', people);
    const perPerson = () => Boolean(services.find((s) => s.id === Number(service.value))?.per_person);
    const showPeople = () => { peopleField.style.display = perPerson() ? '' : 'none'; };
    const artist = h('select', {});
    const fillArtists = () => artist.replaceChildren(h('option', { value: 'any' }, 'Any available artist'),
      ...artists.filter((a) => a.active && a.service_ids.includes(Number(service.value))).map((a) => h('option', { value: a.id }, a.name)));
    const pick = slotPicker(() => service.value && `service_id=${service.value}&artist_id=${artist.value}&people=${perPerson() ? Number(people.value) || 1 : 1}`, state.date < state.me.today ? state.me.today : state.date);
    service.addEventListener('change', () => { fillArtists(); showPeople(); pick.load(); });
    people.addEventListener('change', pick.load);
    artist.addEventListener('change', pick.load);
    const tell = notifyBox();
    dialog('New appointment', (body) => {
      fillArtists(); showPeople(); pick.load();
      body.append(h('div', { class: 'grid2' }, field('Client name', name), field('Client WhatsApp number', phone),
        field('Service', service), peopleField, field('Makeup artist', artist), field('Date', pick.date), field('Time', pick.time)),
      h('label', { class: 'check' }, tell, 'Send the client a WhatsApp confirmation'));
    }, async () => {
      if (pick.time.value === '') throw new Error('Please choose a time');
      const r = await api('POST', '/appointments', {
        client_name: name.value, client_phone: phone.value, service_id: Number(service.value), artist_id: artist.value,
        date: pick.date.value, minutes: Number(pick.time.value), notify: tell.checked,
        people: perPerson() ? Number(people.value) || 1 : 1,
      });
      state.date = pick.date.value; state.mode = 'day';
      toast(`Booked.${whatsappNote(r.whatsapp)}`);
      render();
    }, 'Book');
  }

  function moveAppointment(a) {
    const pick = slotPicker(() => `appointment_id=${a.id}`, a.date < state.me.today ? state.me.today : a.date);
    const tell = notifyBox();
    dialog('Reschedule appointment', (body) => {
      pick.load();
      body.append(h('p', {}, `${a.client}: ${a.service} with ${a.artist}`), h('p', { class: 'muted small' }, `Now: ${longDate(a.date)} at ${a.time}`),
        h('div', { class: 'grid2' }, field('New date', pick.date), field('New time', pick.time)),
        h('label', { class: 'check' }, tell, 'Tell the client on WhatsApp'));
    }, async () => {
      if (pick.time.value === '') throw new Error('Please choose a time');
      const r = await api('POST', `/appointments/${a.id}/reschedule`, { date: pick.date.value, minutes: Number(pick.time.value), notify: tell.checked });
      toast(`Rescheduled.${whatsappNote(r.whatsapp)}`);
      render();
    }, 'Reschedule');
  }

  function cancelAppointment(a) {
    const tell = notifyBox();
    dialog('Cancel this appointment?', (body) => body.append(
      h('p', {}, `${a.client}: ${a.service} with ${a.artist}`), h('p', { class: 'muted small' }, `${longDate(a.date)} at ${a.time}`),
      h('label', { class: 'check' }, tell, 'Tell the client on WhatsApp')),
    async () => {
      const r = await api('POST', `/appointments/${a.id}/cancel`, { notify: tell.checked });
      toast(`Cancelled.${whatsappNote(r.whatsapp)}`);
      render();
    }, 'Yes, cancel it');
  }

  // ---- services ----
  async function servicesView(main) {
    const list = await api('GET', '/services');
    const edit = (s) => {
      const name = h('input', { value: s?.name || '', maxlength: 60 });
      const short = h('input', { value: s?.short_name || '', maxlength: 24 });
      const per = h('input', { type: 'checkbox', checked: Boolean(s?.per_person) });
      const desc = h('input', { value: s?.description || '' });
      const mins = h('input', { type: 'number', min: 5, step: 5, value: s?.duration_minutes || 60 });
      const price = h('input', { type: 'number', min: 0, value: s?.price_kes ?? '' });
      const active = h('input', { type: 'checkbox', checked: s ? s.active : true });
      dialog(s ? 'Edit service' : 'New service', (body) => body.append(
        field('Name', name),
        field('Short name for the WhatsApp list (only needed when the name is longer than 24 letters)', short),
        field('Short description', desc),
        h('div', { class: 'grid2' }, field('How long it takes (minutes)', mins), field('Price in KES (shown for information only)', price)),
        h('label', { class: 'check' }, per, 'The price and the time are per person (for groups, such as bridesmaids)'),
        h('label', { class: 'check' }, active, 'Clients can book this service')),
      async () => {
        const data = { name: name.value, description: desc.value, duration_minutes: Number(mins.value), price_kes: price.value === '' ? null : Number(price.value), active: active.checked, short_name: short.value, per_person: per.checked };
        await (s ? api('PUT', `/services/${s.id}`, data) : api('POST', '/services', data));
        render();
      });
    };
    main.append(h('div', { class: 'head' }, h('h2', {}, 'Services'), h('button', { onclick: () => edit(null) }, 'Add service')));
    if (!list.length) main.append(h('div', { class: 'card empty' }, 'No services yet. Add your first service.'));
    for (const s of list) {
      main.append(h('div', { class: 'card row' },
        h('div', { class: 'grow' }, h('div', { class: 'who' }, s.name, ' ', !s.active && h('span', { class: 'badge off' }, 'Hidden')),
          h('div', { class: 'muted small' }, [svcLine(s), s.description].filter(Boolean).join(' · '))),
        h('div', { class: 'actions' }, h('button', { class: 'ghost tiny', onclick: () => edit(s) }, 'Edit'),
          h('button', { class: 'danger tiny', onclick: guard(async () => {
            if (!confirm(`Remove "${s.name}"?`)) return;
            const r = await api('DELETE', `/services/${s.id}`);
            toast(r.switched_off ? 'This service has bookings, so it was hidden, not deleted.' : 'Removed.');
            render();
          }) }, 'Remove'))));
    }
  }

  // ---- makeup artists ----
  async function artistsView(main) {
    const [list, services] = await Promise.all([api('GET', '/artists'), api('GET', '/services')]);
    const edit = (a) => {
      const name = h('input', { value: a?.name || '', maxlength: 24 });
      const role = h('input', { value: a?.role || '', maxlength: 60, placeholder: 'Senior Makeup Artist' });
      const active = h('input', { type: 'checkbox', checked: a ? a.active : true });
      const boxes = services.map((s) => [s, h('input', { type: 'checkbox', checked: a ? a.service_ids.includes(s.id) : true })]);
      dialog(a ? 'Edit makeup artist' : 'New makeup artist', (body) => body.append(
        field('Name', name), field('Role', role), h('p', { class: 'muted small' }, 'Services she does:'),
        boxes.map(([s, box]) => h('label', { class: 'check' }, box, s.name)),
        h('label', { class: 'check' }, active, 'Clients can book her')),
      async () => {
        const data = { name: name.value, role: role.value, active: active.checked, service_ids: boxes.filter(([, b]) => b.checked).map(([s]) => s.id) };
        await (a ? api('PUT', `/artists/${a.id}`, data) : api('POST', '/artists', data));
        render();
      });
    };
    main.append(h('div', { class: 'head' }, h('h2', {}, 'Makeup artists'), h('button', { onclick: () => edit(null) }, 'Add makeup artist')));
    if (!list.length) main.append(h('div', { class: 'card empty' }, 'No makeup artists yet.'));
    for (const a of list) {
      const does = services.filter((s) => a.service_ids.includes(s.id)).map((s) => s.name);
      main.append(h('div', { class: 'card row' },
        h('div', { class: 'grow' }, h('div', { class: 'who' }, a.name, ' ', !a.active && h('span', { class: 'badge off' }, 'Hidden')),
          a.role && h('div', { class: 'small' }, a.role),
          h('div', { class: 'muted small' }, does.length ? does.join(', ') : 'No services chosen yet, so she cannot be booked'),
          h('div', { class: 'muted small' }, a.own_hours ? 'Has her own working hours' : 'Follows the salon opening hours')),
        h('div', { class: 'actions' }, h('button', { class: 'ghost tiny', onclick: () => edit(a) }, 'Edit'),
          h('button', { class: 'ghost tiny', onclick: () => { state.hoursFor = String(a.id); state.tab = 'hours'; render(); } }, 'Hours'),
          h('button', { class: 'danger tiny', onclick: guard(async () => {
            if (!confirm(`Remove ${a.name}?`)) return;
            const r = await api('DELETE', `/artists/${a.id}`);
            toast(r.switched_off ? 'She has bookings, so she was hidden, not deleted.' : 'Removed.');
            render();
          }) }, 'Remove'))));
    }
  }

  // ---- working hours and days off ----
  async function hoursView(main) {
    const artists = await api('GET', '/artists');
    const who = state.hoursFor && artists.some((a) => String(a.id) === state.hoursFor) ? state.hoursFor : 'salon';
    const [hours, closed, salonHours] = await Promise.all([
      api('GET', `/hours?artist_id=${who}`), api('GET', '/closed-dates'), who === 'salon' ? null : api('GET', '/hours?artist_id=salon')]);
    const select = h('select', { onchange: (e) => { state.hoursFor = e.target.value; render(); } },
      h('option', { value: 'salon', selected: who === 'salon' }, 'The salon (opening hours)'),
      artists.map((a) => h('option', { value: a.id, selected: String(a.id) === who }, a.name)));
    const shown = hours.follows_salon ? salonHours.days : hours.days;
    const follow = h('input', { type: 'checkbox', checked: hours.follows_salon });
    const rows = [1, 2, 3, 4, 5, 6, 0].map((wd) => {
      const d = shown.find((x) => x.weekday === wd);
      const open = h('input', { type: 'checkbox', checked: Boolean(d) });
      const from = h('input', { type: 'time', value: d?.opens || '08:00', 'aria-label': `${DAYS[wd]} from` });
      const to = h('input', { type: 'time', value: d?.closes || '19:00', 'aria-label': `${DAYS[wd]} to` });
      const bFrom = h('input', { type: 'time', value: d?.break_start || '', 'aria-label': `${DAYS[wd]} break from` });
      const bTo = h('input', { type: 'time', value: d?.break_end || '', 'aria-label': `${DAYS[wd]} break to` });
      return { wd, open, from, to, bFrom, bTo, el: h('div', { class: 'day' }, h('label', { class: 'check', style: 'margin:0' }, open, DAYS[wd]), from, to, h('span', { class: 'muted small' }, 'Break'), bFrom, bTo) };
    });
    const sync = () => rows.forEach((r) => { r.open.disabled = follow.checked; r.from.disabled = r.to.disabled = r.bFrom.disabled = r.bTo.disabled = follow.checked || !r.open.checked; });
    follow.addEventListener('change', sync); rows.forEach((r) => r.open.addEventListener('change', sync)); sync();
    const save = guard(async () => {
      await api('PUT', '/hours', {
        artist_id: who, follow_salon: who !== 'salon' && follow.checked,
        days: rows.filter((r) => r.open.checked).map((r) => ({ weekday: r.wd, opens: r.from.value, closes: r.to.value, break_start: r.bFrom.value, break_end: r.bTo.value })),
      });
      toast('Working hours saved.'); render();
    });
    main.append(h('div', { class: 'head' }, h('h2', {}, 'Working hours')),
      h('div', { class: 'card' }, field('Hours for', select),
        who !== 'salon' && h('label', { class: 'check' }, follow, 'She works the same hours as the salon'),
        h('div', { class: 'days' }, rows.map((r) => r.el)),
        h('p', { class: 'muted small', style: 'margin-top:12px' }, 'Untick a day to mark it as closed. Clients are only offered times inside these hours, never during a break, and never outside the salon opening hours. Leave the break empty if there is none.'),
        h('button', { onclick: save }, 'Save hours')));

    const day = h('input', { type: 'date', min: state.me.today });
    const forWho = h('select', {}, h('option', { value: 'salon' }, 'Whole salon closed'), artists.map((a) => h('option', { value: a.id }, `${a.name} is off`)));
    const reason = h('input', { placeholder: 'For example: public holiday' });
    main.append(h('h3', { style: 'margin:26px 0 6px' }, 'Block a date'),
      h('p', { class: 'muted small' }, 'For a public holiday, or when a makeup artist is on leave. Clients cannot book that date.'),
      h('div', { class: 'card' }, h('div', { class: 'grid2' }, field('Date', day), field('Who', forWho)), field('Reason (only you see this)', reason),
        h('button', { onclick: guard(async () => {
          await api('POST', '/closed-dates', { day: day.value, artist_id: forWho.value, reason: reason.value });
          toast('Day off added. Check that day for bookings you may need to move.'); render();
        }) }, 'Block this date')));
    for (const c of closed) {
      main.append(h('div', { class: 'card row' },
        h('div', { class: 'grow' }, h('div', { class: 'who' }, longDate(c.day.slice(0, 10))),
          h('div', { class: 'muted small' }, [c.artist ? `${c.artist} is off` : 'Whole salon closed', c.reason].filter(Boolean).join(' · '))),
        h('button', { class: 'danger tiny', onclick: guard(async () => { await api('DELETE', `/closed-dates/${c.id}`); render(); }) }, 'Remove')));
    }
  }

  // ---- settings ----
  async function settingsView(main) {
    const s = state.me.salon;
    const f = {
      name: h('input', { value: s.name }), address: h('input', { value: s.address }), contact_phone: h('input', { value: s.contact_phone }),
      owner_name: h('input', { value: s.owner_name }), owner_whatsapp: h('input', { value: s.owner_whatsapp ? `+${s.owner_whatsapp}` : '', inputmode: 'tel' }),
      slot_minutes: h('select', {}, [15, 30, 60].map((m) => h('option', { value: m, selected: s.slot_minutes === m }, `Every ${m} minutes`))),
      booking_days_ahead: h('input', { type: 'number', min: 1, max: 180, value: s.booking_days_ahead }),
      gap: h('input', { type: 'number', min: 0, max: 120, step: 5, value: s.gap_minutes }),
      min_notice: h('input', { type: 'number', min: 0, step: 0.5, value: s.min_notice_minutes / 60 }),
      change_notice: h('input', { type: 'number', min: 0, step: 0.5, value: s.change_notice_minutes / 60 }),
      reminder1: h('input', { type: 'number', min: 0, step: 0.5, value: s.reminder1_minutes / 60 }),
      reminder2: h('input', { type: 'time', value: s.morning_reminder_time || '' }),
    };
    const hrs = (el) => Math.round(Number(el.value) * 60);
    main.append(h('div', { class: 'head' }, h('h2', {}, 'Settings')),
      h('div', { class: 'card' }, h('h3', { style: 'margin-bottom:12px' }, 'Your salon'),
        h('div', { class: 'grid2' }, field('Salon name', f.name), field('Salon WhatsApp number for bookings (shown to clients)', f.contact_phone)),
        field('Address (shown in confirmations and reminders)', f.address),
        h('div', { class: 'grid2' }, field('Your name', f.owner_name), field('Your WhatsApp number (for the daily reports)', f.owner_whatsapp)),
        h('p', { class: 'muted small' }, `Reports are sent every day at ${clock(s.morning_report_time)} and ${clock(s.evening_report_time)}, East Africa Time.`)),
      h('div', { class: 'card' }, h('h3', { style: 'margin-bottom:12px' }, 'Booking rules'),
        h('div', { class: 'grid2' }, field('Appointment start times', f.slot_minutes), field('How many days ahead clients can book', f.booking_days_ahead),
          field('Cleaning and preparation time after every appointment (minutes)', f.gap),
          field('Shortest notice for a new booking (hours)', f.min_notice), field('Clients can cancel or reschedule until (hours before)', f.change_notice),
          field('First reminder (hours before, 0 = off)', f.reminder1), field('Reminder on the morning of the appointment (time, empty = off)', f.reminder2))),
      h('button', { onclick: guard(async () => {
        const r = await api('PUT', '/salon', {
          name: f.name.value, address: f.address.value, contact_phone: f.contact_phone.value, owner_name: f.owner_name.value,
          owner_whatsapp: f.owner_whatsapp.value, slot_minutes: Number(f.slot_minutes.value), booking_days_ahead: Number(f.booking_days_ahead.value), gap_minutes: Number(f.gap.value),
          min_notice_minutes: hrs(f.min_notice), change_notice_minutes: hrs(f.change_notice),
          reminder1_minutes: hrs(f.reminder1), morning_reminder_time: f.reminder2.value,
        });
        state.me.salon = r.salon; toast('Settings saved.'); render();
      }) }, 'Save settings'));
  }

  // ---- WhatsApp simulator (practice mode only) ----
  function bold(text) { // WhatsApp *bold* -> <b>, built safely from text
    return String(text).split(/(\*[^*\n]+\*)/g).map((p) => (/^\*[^*\n]+\*$/.test(p) ? h('b', {}, p.slice(1, -1)) : p));
  }
  async function simView(main) {
    const sim = state.sim;
    const chat = h('div', { class: 'chat' });
    const input = h('input', { placeholder: 'Type a message', 'aria-label': 'Message' });
    const who = () => (sim.as === 'owner' ? 'as=owner' : `from=${encodeURIComponent(sim.from)}`);
    const key = () => (sim.as === 'owner' ? 'owner' : sim.from.replace(/\D/g, ''));
    const send = guard(async (text, replyId, label) => {
      sim.sent.push({ key: key(), at: new Date().toISOString(), text: label || text });
      await api('POST', '/sim/send', { as: sim.as, from: sim.from, name: sim.name, text, reply_id: replyId });
      await refresh();
    });
    async function refresh() {
      const out = await api('GET', `/sim/messages?${who()}`);
      const all = [...out.map((m) => ({ ...m, mine: false })), ...sim.sent.filter((m) => m.key === key()).map((m) => ({ ...m, mine: true }))]
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      chat.replaceChildren();
      if (!all.length) chat.append(h('div', { class: 'msg' }, 'Type "Hi" below to start, just like a client would.'));
      all.forEach((m, i) => {
        if (m.mine) { chat.append(h('div', { class: 'msg me' }, m.text)); return; }
        const p = m.payload, isLast = i === all.length - 1 || all.slice(i + 1).every((x) => !x.mine);
        let text = '', opts = [], listLabel = null;
        if (p.type === 'text') text = p.text.body;
        else if (p.type === 'template') { text = m.preview?.body || `[template ${p.template.name}]`; opts = m.preview?.buttons || []; }
        else if (p.interactive.type === 'button') { text = p.interactive.body.text; opts = p.interactive.action.buttons.map((b) => b.reply); }
        else { text = p.interactive.body.text; listLabel = p.interactive.action.button; opts = p.interactive.action.sections.flatMap((s) => s.rows); }
        chat.append(h('div', { class: 'msg' }, p.type === 'template' && h('span', { class: 'tag' }, 'Approved template message'), bold(text)));
        if (opts.length) {
          chat.append(h('div', { class: 'opts' }, listLabel && h('div', { class: 'listlabel' }, `☰ ${listLabel}`),
            opts.map((o) => h('button', { disabled: !isLast, onclick: () => send(undefined, o.id, o.title) }, o.title, o.description && h('small', {}, o.description)))));
        }
      });
      chat.scrollTop = chat.scrollHeight;
    }
    const sendText = () => { const t = input.value.trim(); if (t) { input.value = ''; send(t); } };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendText(); });
    const as = h('select', { onchange: (e) => { sim.as = e.target.value; render(); } },
      h('option', { value: 'client', selected: sim.as === 'client' }, 'A client'), h('option', { value: 'owner', selected: sim.as === 'owner' }, 'The salon owner'));
    const from = h('input', { value: sim.from, onchange: (e) => { sim.from = e.target.value; refresh(); } });
    const name = h('input', { value: sim.name, onchange: (e) => { sim.name = e.target.value; } });
    main.append(h('div', { class: 'head' }, h('h2', {}, 'Try it')),
      h('div', { class: 'sim' },
        h('div', {}, h('div', { class: 'card' },
          h('p', {}, 'This is a practice WhatsApp chat. It uses the real booking system, so bookings you make here appear under Appointments.'),
          field('Chat as', as),
          sim.as === 'client' && [field('Client phone number', from), field('Client WhatsApp name', name)],
          h('button', { class: 'ghost', onclick: guard(async () => {
            const r = await api('POST', '/sim/run-scheduler');
            toast(`Checked now: ${r.reminders} reminder(s) and ${r.reports} report(s) sent.`); refresh();
          }) }, 'Send due reminders and reports now'),
          h('p', { class: 'muted small', style: 'margin-top:12px' }, 'Reminders and reports are sent by themselves every minute when they are due. This button only checks straight away.'))),
        h('div', { class: 'phone' },
          h('div', { class: 'bar' }, state.me.salon.name, h('small', {}, sim.as === 'owner' ? 'Seen by the owner' : 'Seen by the client')),
          chat, h('div', { class: 'compose' }, input, h('button', { onclick: sendText }, 'Send')))));
    await refresh();
  }

  const VIEWS = { appointments: appointmentsView, stats: statsView, services: servicesView, artists: artistsView, hours: hoursView, settings: settingsView, sim: simView };

  async function start() {
    try {
      state.me = await api('GET', '/me');
      state.date = state.date || state.me.today;
    } catch { state.me = null; }
    render();
  }
  start();
})();
