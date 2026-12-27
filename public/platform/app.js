// Glow Booking onboarding page: add a salon and connect it to its WhatsApp number.
// All typed text is put on the page as text, never as HTML.
(() => {
  const app = document.getElementById('app');
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const state = { in: false, view: 'list', data: null, created: null };

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked' || k === 'disabled') el[k] = Boolean(v);
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  async function api(method, path, body) {
    const res = await fetch(`/api/platform${path}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin',
    });
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/login') { state.in = false; render(); throw new Error('Please log in'); }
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
  const field = (label, input) => h('label', {}, label, input);
  const phone = (n) => (n ? `+${n}` : 'not set');

  function loginView() {
    const pass = h('input', { type: 'password', autocomplete: 'current-password' });
    const err = h('div', { class: 'err' });
    const go = async () => {
      err.textContent = '';
      try { await api('POST', '/login', { password: pass.value }); state.in = true; state.view = 'list'; render(); }
      catch (e) { err.textContent = e.message; }
    };
    pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    return h('div', { class: 'login' },
      h('div', { class: 'brand' }, 'Glow ', h('span', {}, 'Booking')),
      h('p', { class: 'muted' }, 'Salons · for the Glow Booking team'),
      h('div', { class: 'card' }, field('Password', pass), err, h('button', { onclick: go }, 'Log in')));
  }

  // ---- list of salons ----
  function connectDialog(s) {
    const booking = h('input', { inputmode: 'tel', value: s.booking_whatsapp ? `+${s.booking_whatsapp}` : '' });
    const pid = h('input', { inputmode: 'numeric', value: s.phone_number_id, placeholder: '123456789012345' });
    const token = h('input', { type: 'password', autocomplete: 'off', placeholder: s.own_token ? 'Saved. Type a new one to replace it.' : 'Leave empty to use the main one' });
    const active = h('input', { type: 'checkbox', checked: s.active });
    const err = h('div', { class: 'err' });
    const d = h('dialog', {});
    const close = () => { d.close(); d.remove(); };
    d.append(h('div', { class: 'inner' }, h('h3', {}, `WhatsApp for ${s.name}`),
      field('WhatsApp Business number (clients write to this number)', booking),
      field('Phone number ID (from Meta, WhatsApp → API Setup)', pid),
      field('Access token, only if this number is in a different WhatsApp account', token),
      h('label', { class: 'check' }, active, 'This salon is switched on'),
      h('p', { class: 'muted small' }, 'A salon that is switched off does not answer clients and sends no reminders or reports.'),
      err,
      h('div', { class: 'foot' }, h('button', { class: 'ghost', onclick: close }, 'Close'),
        h('button', { onclick: async () => {
          err.textContent = '';
          try {
            await api('PUT', `/salons/${s.id}`, { booking_whatsapp: booking.value, phone_number_id: pid.value, access_token: token.value, active: active.checked });
            close(); toast('Saved.'); render();
          } catch (e) { err.textContent = e.message; }
        } }, 'Save'))));
    document.body.append(d);
    d.showModal();
  }
  function secretDialog(title, email, password) {
    const d = h('dialog', {});
    d.append(h('div', { class: 'inner' }, h('h3', {}, title),
      h('div', { class: 'secret' }, h('div', {}, 'Email: ', h('b', {}, email)), h('div', {}, 'Password: ', h('b', {}, password))),
      h('p', { class: 'muted small' }, 'Write the password down now and give it to the owner. It is shown only once.'),
      h('div', { class: 'foot' }, h('button', { onclick: () => { d.close(); d.remove(); } }, 'I have saved it'))));
    document.body.append(d);
    d.showModal();
  }

  async function listView(main) {
    const { salons, live } = await api('GET', '/salons');
    main.append(h('div', { class: 'head' }, h('h2', {}, 'Salons'), h('button', { class: 'big', onclick: () => { state.view = 'new'; render(); } }, '+ Add a salon')));
    if (!live) main.append(h('div', { class: 'card muted small' }, 'Practice mode: no real WhatsApp messages are sent. Salons you add here are saved and can be tried in each owner’s dashboard under "Try it".'));
    for (const s of salons) {
      const status = !s.active ? ['Switched off', 'off'] : s.connected ? ['WhatsApp connected', 'ok'] : ['WhatsApp not connected yet', 'warn'];
      main.append(h('div', { class: 'card row' },
        h('div', { class: 'grow' },
          h('div', { class: 'who' }, s.name, ' ', h('span', { class: `badge ${status[1]}` }, status[0])),
          h('div', { class: 'small' }, `${s.location || 'No location'} · Owner: ${s.owner_name || 'not set'} (${phone(s.owner_whatsapp)})`),
          h('div', { class: 'muted small' }, `Booking number: ${phone(s.booking_whatsapp)} · Phone number ID: ${s.phone_number_id || 'not set'}`),
          h('div', { class: 'muted small' }, `${s.services} ${s.services === 1 ? 'service' : 'services'} · ${s.artists} ${s.artists === 1 ? 'makeup artist' : 'makeup artists'} · Owner login: ${s.login_email}`)),
        h('div', { class: 'actions' },
          h('button', { class: 'ghost tiny', onclick: () => connectDialog(s) }, 'WhatsApp'),
          h('button', { class: 'ghost tiny', onclick: guard(async () => {
            if (!confirm(`Make a new dashboard password for ${s.name}? The owner’s old password will stop working.`)) return;
            const r = await api('POST', `/salons/${s.id}/password`);
            secretDialog(`New password for ${s.name}`, r.login_email, r.login_password);
          }) }, 'New password'))));
    }
  }

  // ---- add a salon ----
  function newView(main) {
    const f = {
      name: h('input', { maxlength: 80 }), owner: h('input', { maxlength: 60 }),
      ownerWa: h('input', { inputmode: 'tel', placeholder: '0712 345 678' }),
      location: h('input', { maxlength: 200, placeholder: 'Kilimani, Nairobi' }),
      booking: h('input', { inputmode: 'tel', placeholder: '0798 765 432' }),
      pid: h('input', { inputmode: 'numeric', placeholder: 'Can be added later' }),
      email: h('input', { type: 'email', autocomplete: 'off' }),
    };
    const dayRows = [1, 2, 3, 4, 5, 6, 0].map((wd) => {
      const open = h('input', { type: 'checkbox', checked: wd !== 0 });
      const from = h('input', { type: 'time', value: '09:00', 'aria-label': `${DAYS[wd]} opens` });
      const to = h('input', { type: 'time', value: '19:00', 'aria-label': `${DAYS[wd]} closes` });
      const sync = () => { from.disabled = to.disabled = !open.checked; };
      open.addEventListener('change', sync); sync();
      return { wd, open, from, to, el: h('div', { class: 'day', style: 'grid-template-columns:130px 1fr 1fr' }, h('label', { class: 'check', style: 'margin:0' }, open, DAYS[wd]), from, to) };
    });

    const services = [], artists = [];
    const serviceBox = h('div', {}), artistBox = h('div', {});
    const serviceNames = () => services.map((s) => s.name.value.trim()).filter(Boolean);
    const refreshDoes = () => artists.forEach((a) => a.fill());
    const addService = () => {
      const s = {
        name: h('input', { maxlength: 60, placeholder: 'Soft Glam Makeup', onchange: refreshDoes }),
        minutes: h('input', { type: 'number', min: 5, step: 5, value: 60 }),
        price: h('input', { type: 'number', min: 0, placeholder: '5000' }),
        per: h('input', { type: 'checkbox' }),
      };
      s.el = h('div', { class: 'rowline' }, field('Service', s.name), field('Minutes', s.minutes), field('Price (KES)', s.price),
        h('label', { class: 'check' }, s.per, 'Per person'),
        h('button', { class: 'danger tiny', onclick: () => { services.splice(services.indexOf(s), 1); s.el.remove(); refreshDoes(); } }, 'Remove'));
      services.push(s); serviceBox.append(s.el);
    };
    const addArtist = () => {
      const a = { name: h('input', { maxlength: 24, placeholder: 'Grace' }), role: h('input', { maxlength: 60, placeholder: 'Senior Makeup Artist' }), all: h('input', { type: 'checkbox', checked: true }), picked: new Set() };
      const does = h('div', { class: 'does' });
      a.fill = () => {
        does.replaceChildren(h('label', { class: 'check' }, a.all, 'She does every service'));
        if (a.all.checked) return;
        for (const n of serviceNames()) {
          const box = h('input', { type: 'checkbox', checked: a.picked.has(n), onchange: (e) => { if (e.target.checked) a.picked.add(n); else a.picked.delete(n); } });
          does.append(h('label', { class: 'check' }, box, n));
        }
      };
      a.all.addEventListener('change', a.fill);
      a.el = h('div', { class: 'rowline artist' }, field('Name', a.name), field('Role', a.role),
        h('button', { class: 'danger tiny', onclick: () => { artists.splice(artists.indexOf(a), 1); a.el.remove(); } }, 'Remove'), does);
      a.fill();
      artists.push(a); artistBox.append(a.el);
    };
    addService(); addArtist();

    const err = h('div', { class: 'err' });
    const save = h('button', { class: 'big', onclick: async () => {
      err.textContent = ''; save.disabled = true;
      try {
        const names = serviceNames();
        for (const a of artists) {
          if (a.name.value.trim() && !a.all.checked && !names.some((n) => a.picked.has(n))) throw new Error(`Please tick at least one service for ${a.name.value.trim()}, or tick "She does every service".`);
        }
        state.created = await api('POST', '/salons', {
          name: f.name.value, owner_name: f.owner.value, owner_whatsapp: f.ownerWa.value, location: f.location.value,
          booking_whatsapp: f.booking.value, phone_number_id: f.pid.value, login_email: f.email.value,
          hours: dayRows.filter((r) => r.open.checked).map((r) => ({ weekday: r.wd, opens: r.from.value, closes: r.to.value })),
          services: services.map((s) => ({ name: s.name.value, minutes: Number(s.minutes.value), price: s.price.value === '' ? '' : Number(s.price.value), per_person: s.per.checked })),
          artists: artists.map((a) => ({ name: a.name.value, role: a.role.value, services: a.all.checked ? [] : names.filter((n) => a.picked.has(n)) })),
        });
        state.view = 'done'; render(); window.scrollTo(0, 0);
      } catch (e) { err.textContent = e.message; err.scrollIntoView?.({ block: 'center' }); } finally { save.disabled = false; }
    } }, 'Add this salon');

    main.append(
      h('div', { class: 'head' }, h('h2', {}, 'Add a salon'), h('button', { class: 'ghost', onclick: () => { state.view = 'list'; render(); } }, 'Back to salons')),
      h('div', { class: 'card' }, h('div', { class: 'step' }, '1. The salon'),
        h('div', { class: 'grid2' }, field('Salon name', f.name), field('Location', f.location),
          field('Owner name', f.owner), field('Owner WhatsApp number (the daily reports go here)', f.ownerWa))),
      h('div', { class: 'card' }, h('div', { class: 'step' }, '2. WhatsApp Business number'),
        h('div', { class: 'grid2' }, field('WhatsApp Business number (clients write to this number)', f.booking),
          field('Phone number ID from Meta', f.pid)),
        h('p', { class: 'muted small' }, 'Every salon needs its own WhatsApp Business number. The Phone number ID is how Glow Booking knows which salon a message is for. You can add it later, when the number is set up in Meta.')),
      h('div', { class: 'card' }, h('div', { class: 'step' }, '3. Opening hours'),
        h('div', { class: 'days' }, dayRows.map((r) => r.el)),
        h('p', { class: 'muted small', style: 'margin-top:10px' }, 'Untick a day when the salon is closed.')),
      h('div', { class: 'card' }, h('div', { class: 'step' }, '4. Services and prices'), serviceBox,
        h('button', { class: 'ghost', style: 'margin-top:12px', onclick: addService }, '+ Add another service'),
        h('p', { class: 'muted small', style: 'margin-top:10px' }, 'Tick "Per person" for group services such as bridesmaids, where the price and the time are for each person.')),
      h('div', { class: 'card' }, h('div', { class: 'step' }, '5. Makeup artists'), artistBox,
        h('button', { class: 'ghost', style: 'margin-top:12px', onclick: addArtist }, '+ Add another makeup artist'),
        h('p', { class: 'muted small', style: 'margin-top:10px' }, 'Each makeup artist starts with the salon’s opening hours. Her own hours, breaks and days off are set in the salon’s dashboard.')),
      h('div', { class: 'card' }, h('div', { class: 'step' }, '6. Owner’s dashboard login'),
        field('Email the owner will log in with', f.email),
        h('p', { class: 'muted small' }, 'A password is made for you and shown once on the next screen.')),
      err, save);
  }

  function doneView(main) {
    const c = state.created, s = c.salon;
    main.append(
      h('div', { class: 'head' }, h('h2', {}, `${s.name} has been added`)),
      h('div', { class: 'card' }, h('div', { class: 'step' }, 'Owner’s dashboard login'),
        h('div', { class: 'secret' }, h('div', {}, 'Address: ', h('b', {}, `${location.origin}/admin`)), h('div', {}, 'Email: ', h('b', {}, c.login_email)), h('div', {}, 'Password: ', h('b', {}, c.login_password))),
        h('p', { class: 'muted small' }, 'Write the password down now and give it to the owner. It is shown only once. If it is lost, make a new one from the list of salons.')),
      h('div', { class: 'card' }, h('div', { class: 'step' }, 'What is saved'),
        h('p', {}, `${s.services} ${s.services === 1 ? 'service' : 'services'} and ${s.artists} ${s.artists === 1 ? 'makeup artist' : 'makeup artists'}. Owner: ${s.owner_name} (${phone(s.owner_whatsapp)}). Booking number: ${phone(s.booking_whatsapp)}.`),
        h('div', { class: 'step' }, 'Next steps'),
        h('ol', { class: 'next' },
          s.phone_number_id ? null : h('li', {}, 'Set up the salon’s WhatsApp Business number in Meta, then add its Phone number ID here: Salons → WhatsApp.'),
          h('li', {}, 'In Meta, make sure this number’s messages are sent to the same Glow Booking webhook address as your other salons.'),
          h('li', {}, 'Check that the six message templates are approved for the WhatsApp account this number belongs to.'),
          h('li', {}, 'Log in to the salon’s dashboard to set each makeup artist’s own hours and breaks, and to try a booking.'))),
      h('div', { class: 'actions' },
        h('button', { onclick: () => { state.created = null; state.view = 'list'; render(); } }, 'Back to salons'),
        h('button', { class: 'ghost', onclick: () => { state.created = null; state.view = 'new'; render(); } }, 'Add another salon')));
  }

  async function render() {
    app.replaceChildren();
    if (!state.in) { app.append(loginView()); return; }
    const main = h('main', {});
    app.append(h('div', { class: 'top' },
      h('div', { class: 'brand' }, 'Glow ', h('span', {}, 'Booking')),
      h('div', { class: 'salon' }, 'Salons'),
      h('button', { class: 'tiny', onclick: guard(async () => { await api('POST', '/logout'); state.in = false; render(); }) }, 'Log out')), main);
    try { await (state.view === 'new' ? newView(main) : state.view === 'done' && state.created ? doneView(main) : listView(main)); }
    catch (e) { if (state.in) main.replaceChildren(h('div', { class: 'empty' }, e.message)); }
  }

  (async () => {
    try { await api('GET', '/salons'); state.in = true; } catch { state.in = false; }
    render();
  })();
})();
