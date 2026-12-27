// MT Aesthetics · API pública: reserva abierta y app de la clienta (enlace personal).
// El catálogo, el horario y las reglas de salud se leen de public/app.html para que el programa
// de María y la reserva pública usen exactamente las mismas reglas.
// El depósito se cobra por Zelle y María lo verifica en su banco.
// Puntos de enganche para después: RESEND_API_KEY (correo), TWILIO_* (SMS).
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

function loadCatalog(appFile) {
  const src = fs.readFileSync(appFile, 'utf8');
  const a = src.indexOf('const OPEN='), b = src.indexOf('/* Ventas */');
  if (a < 0 || b < 0) throw new Error('No se encontró el catálogo en app.html');
  const code = src.slice(a, b) + '\n;({OPEN,CLOSE,STEP,HOURS,CATS,SERVICES,SVC,HEALTH,CONTRA,CONSENT_SVCS,REBOOK_DAYS,contraFor,needsConsent,consentText,consentTextEn,applyCatalog,applyHours});';
  return vm.runInNewContext(code, {});
}

const AFTERCARE = {
  'Faciales': ['Evita el sol directo 48 horas y usa protector SPF 30 o más cada día.', 'No uses retinol, ácidos ni exfoliantes por 3 días.', 'Hidrata la piel mañana y noche.', 'Si notas enrojecimiento que no baja en 48 horas, escríbele a María.'],
  'Masajes': ['Toma bastante agua el resto del día.', 'Evita duchas muy calientes por unas horas.', 'Descansa y evita ejercicio intenso hoy.'],
  'Wax · Mujeres': ['Nada de sol, sauna, piscina ni ejercicio intenso por 24 horas.', 'No uses cremas perfumadas en la zona por 24 horas.', 'Exfolia suavemente a partir del tercer día para evitar vellos encarnados.', 'Usa ropa holgada hoy.'],
  'Wax · Hombres': ['Nada de sol, sauna, piscina ni ejercicio intenso por 24 horas.', 'No uses cremas perfumadas en la zona por 24 horas.', 'Exfolia suavemente a partir del tercer día para evitar vellos encarnados.'],
  'HIFU': ['Es normal sentir la zona sensible o un poco hinchada por unos días.', 'Usa protector solar diario.', 'Evita calor intenso (sauna, vapor) por 3 días.', 'Los resultados se ven poco a poco en las siguientes semanas.'],
  'Consulta': ['Trae a tu próxima cita la lista de productos que usas.']
};

const WAX_CARE_EN = ['No sun, sauna, pool or intense exercise for 24 hours.', 'Keep scented creams off the area for 24 hours.', 'From the third day, exfoliate gently to help prevent ingrown hairs.', 'Wear loose clothing today.'];
const AFTERCARE_EN = {
  'Faciales': ['Avoid direct sun for 48 hours and wear SPF 30 or higher every day.', 'Skip retinol, acids and scrubs for 3 days.', 'Moisturize morning and night.', 'If redness hasn’t settled after 48 hours, message María.'],
  'Masajes': ['Drink plenty of water for the rest of the day.', 'Avoid very hot showers for a few hours.', 'Rest and skip intense exercise today.'],
  'Wax · Mujeres': WAX_CARE_EN, 'Wax · Hombres': WAX_CARE_EN.slice(0, 3),
  'HIFU': ['It’s normal for the area to feel tender or slightly swollen for a few days.', 'Wear sunscreen every day.', 'Avoid intense heat (sauna, steam) for 3 days.', 'Results show gradually over the following weeks.'],
  'Consulta': ['Bring a list of the products you use to your next appointment.']
};

const pad = n => String(n).padStart(2, '0');
const ymdNY = (d = new Date()) => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); return p; };
const minNY = (d = new Date()) => { const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).format(d).split(':').map(Number); return h * 60 + m; };
const dow = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`; };
const toMin = hm => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const toHM = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const digits = s => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const uid = () => crypto.randomBytes(6).toString('hex');
const token = () => crypto.randomBytes(18).toString('base64url');
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
const isHM = s => /^\d{2}:\d{2}$/.test(s);
const ACTIVE = new Set(['hold', 'confirmed', 'done', 'paid']);
const BOOK_DAYS_AHEAD = 60;

module.exports = function publicApi({ store, save, send, readBody, PUB }) {
  const cat = loadCatalog(path.join(PUB, 'app.html'));
  const col = c => (store.data[c] = store.data[c] || {});
  const settings = () => ({ deposit: 25, refundHours: 24, ...(col('settings').main || {}) });
  const commit = () => { store.rev++; save(); };

  // ---- integraciones (apagadas hasta que se configuren) ----
  const integrations = {
    email: !!process.env.RESEND_API_KEY,
    sms: !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM)
  };
  // ---- depósito por Zelle (lo verifica María en su banco) ----
  // Flujo: la clienta reserva -> su hora queda apartada -> manda el Zelle y avisa ->
  // María lo ve en su banco y toca "Depósito recibido" -> la cita queda confirmada.
  const HOLD_MIN = 45;        // minutos para mandar el Zelle y avisar
  const VERIFY_HOURS = 24;    // horas que tiene María para verificarlo antes de que la hora se suelte
  const zelle = () => { const S = settings(); return { name: S.zelleName || 'María Teresa', phone: S.zellePhone || '(347) 479-5229' }; };
  const depositOn = () => settings().depositOn !== false && +settings().deposit > 0;
  const POLICY = S => `Tu depósito de $${S.deposit} aparta tu hora, se descuenta del total de tu servicio y no es reembolsable. Si cambias tu cita con más de ${S.refundHours} horas de anticipación desde tu app, el depósito pasa a la nueva fecha. Si cancelas, cambias con menos de ${S.refundHours} horas o no llegas, el depósito no se devuelve.`;

  // Hasta cuándo se aparta la hora una vez que la clienta avisa que ya mandó el Zelle:
  // 24 horas para que María lo verifique, o la hora de la cita si falta menos.
  function verifyUntil(b) {
    const h = hoursUntil(b);
    return new Date(Date.now() + Math.max(0, Math.min(VERIFY_HOURS, h)) * 3600e3).toISOString();
  }
  function depositPublic(bk) {
    const S = settings();
    return { amount: bk.deposit ?? S.deposit, status: bk.depositPaid ? 'recibido' : (bk.depositStatus || 'esperando'),
      zelle: zelle(), policy: POLICY(S), minutes: HOLD_MIN, holdUntil: bk.holdUntil || null };
  }
  // la clienta avisa que ya mandó el Zelle
  function markSent(bid) {
    const bk = col('bookings')[bid];
    if (!bk || bk.depositPaid || bk.depositStatus === 'enviado') return bk;
    bk.depositStatus = 'enviado'; bk.depositSentAt = new Date().toISOString(); bk.depositMethod = 'Zelle';
    if (['hold', 'expired'].includes(bk.status)) bk.status = 'hold';
    bk.holdUntil = verifyUntil(bk);
    bk.log = [...(bk.log || []), { at: new Date().toISOString(), by: 'web', text: `La clienta avisó que mandó el depósito de $${bk.deposit} por Zelle · falta verificarlo` }];
    commit(); notify('deposito-enviado', col('clients')[bk.clientId], bk);
    return bk;
  }
  // llave corta para que la página pueda avisar o soltar la hora sin exponer nada más
  const keyOk = (bk, k) => !!bk && !!bk.releaseKey && typeof k === 'string' && k.length === bk.releaseKey.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(bk.releaseKey));

  async function notify(kind, client, booking) { /* Correo (Resend) y SMS (Twilio). Pendiente de conectar; hoy solo queda registrado. */
    console.log('[aviso]', kind, client?.name, booking?.date, booking?.start, integrations);
  }

  // ---- disponibilidad (mismas reglas que la agenda de María) ----
  function eff(b) { return b.status === 'hold' && b.holdUntil && Date.parse(b.holdUntil) < Date.now() ? 'expired' : b.status; }
  function busyOn(date, ignoreId) {
    const out = [];
    for (const [id, b] of Object.entries(col('bookings'))) if (id !== ignoreId && b.date === date && ACTIVE.has(eff(b))) out.push([toMin(b.start), toMin(b.start) + (b.dur || 60)]);
    for (const k of Object.values(col('blocks'))) if (k.date === date) out.push([toMin(k.start), toMin(k.end)]);
    return out;
  }
  function slots(date, dur, ignoreId) {
    const H = cat.HOURS[dow(date)]; if (!H) return [];
    const t0 = ymdNY(); if (date < t0 || date > addDays(t0, BOOK_DAYS_AHEAD)) return [];
    const busy = busyOn(date, ignoreId), now = minNY(), res = [];
    for (let t = H[0]; t + dur <= H[1]; t += cat.STEP) {
      if (date === t0 && t < now + 120) continue;          // mínimo 2 horas de anticipación
      if (busy.some(([a, z]) => t < z && t + dur > a)) continue;
      res.push(toHM(t));
    }
    return res;
  }
  const label = s => !s ? '' : s.cat === 'HIFU' ? 'HIFU · ' + s.name : s.cat.startsWith('Wax') ? 'Depilación ' + (s.cat.includes('Hombres') ? 'hombre' : 'mujer') + ' · ' + s.name : s.name;
  const svcPublic = s => ({ id: s.id, cat: s.cat, name: s.name, dur: s.dur, priceFrom: s.price, consent: cat.needsConsent(s.id) });

  // ---- límites por IP ----
  const hits = new Map();
  function limited(req, key, max, windowMin) {
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
    const k = key + ':' + ip, now = Date.now(), h = hits.get(k) || { n: 0, at: now };
    if (now - h.at > windowMin * 60e3) { h.n = 0; h.at = now; }
    h.n++; hits.set(k, h); return h.n > max;
  }

  function clientByToken(t) {
    if (!t || t.length < 20) return null;
    for (const [id, c] of Object.entries(col('clients'))) if (c.portalToken && c.portalToken.length === t.length && crypto.timingSafeEqual(Buffer.from(c.portalToken), Buffer.from(t))) return { id, c };
    return null;
  }
  function ensureToken(id) { const c = col('clients')[id]; if (!c.portalToken) { c.portalToken = token(); } return c.portalToken; }
  function findClient(phone, email) {
    const p = digits(phone), e = String(email || '').toLowerCase();
    for (const [id, c] of Object.entries(col('clients'))) if ((p && digits(c.phone) === p) || (e && c.email && c.email.toLowerCase() === e)) return id;
    return null;
  }
  function addReminders(bid, b) {
    const first = (b.client.name || '').split(' ')[0];
    const fu = col('followups'), t = toMin(b.start), h12 = `${(Math.floor(t / 60) + 11) % 12 + 1}:${pad(t % 60)} ${t >= 720 ? 'pm' : 'am'}`;
    if (b.date > ymdNY()) fu['f-' + uid()] = { type: 'reminder24', due: addDays(b.date, -1), clientId: b.clientId, clientName: b.client.name, bookingId: bid, status: 'pending', channel: 'email', createdAt: new Date().toISOString(), message: `Hola ${first}, te esperamos mañana a las ${h12} para tu ${b.serviceName}. Si te surge algo, escríbenos cuanto antes. MT Aesthetics` };
  }
  function skipReminders(bid) { for (const f of Object.values(col('followups'))) if (f.bookingId === bid && f.status === 'pending') f.status = 'skipped'; }
  const hoursUntil = b => { const [y, m, d] = b.date.split('-').map(Number); const startNY = Date.UTC(y, m - 1, d) / 6e4 + toMin(b.start); const nowNY = Date.UTC(...ymdNY().split('-').map((v, i) => i === 1 ? v - 1 : +v)) / 6e4 + minNY(); return (startNY - nowNY) / 60; };
  function sigSvg(name) {
    const n = String(name).replace(/[<&>"]/g, '');
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="120"><rect width="480" height="120" fill="#fff"/><text x="24" y="78" font-family="Brush Script MT, Segoe Script, cursive" font-size="44" fill="#1F2D24">${n}</text></svg>`);
  }

  // qué se le pregunta hoy: antes de su cita (el mismo día) o después (hasta dos días)
  function feelAsk(b) {
    if (!['confirmed', 'done', 'paid'].includes(b.status)) return null;
    const h = hoursUntil(b), end = -(b.dur || 60) / 60;
    if (b.date === ymdNY() && h > -0.25) return b.feelIn ? null : 'antes';
    if (h <= end + .1 && h > -50 + end) return b.feelOut ? null : 'después';
    return null;
  }
  function profile(id, c) {
    const t0 = ymdNY(), S = settings();
    const all = Object.entries(col('bookings')).filter(([, b]) => b.clientId === id).map(([bid, b]) => ({ bid, ...b })).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
    const consents = Object.values(col('consents')).filter(x => x.clientId === id);
    const live = all.filter(b => b.date >= t0 && ['confirmed', 'hold'].includes(eff(b)));
    // se venció el tiempo del depósito: se le explica en vez de que la cita desaparezca
    const lapsed = all.filter(b => eff(b) === 'expired' && !b.released && !b.depositPaid && b.date >= t0 && Date.now() - Date.parse(b.holdUntil || 0) < 48 * 3600e3 && !live.some(x => (x.createdAt || '') > (b.createdAt || ''))).slice(-1);
    const upcoming = [...lapsed, ...live].map(b => ({
      id: b.bid, serviceName: label(cat.SVC[b.serviceId]) || b.serviceName, serviceId: b.serviceId, category: b.category, date: b.date, start: b.start, dur: b.dur, status: eff(b),
      canChange: hoursUntil(b) >= (S.refundHours || 24), depositPaid: !!b.depositPaid && !b.depositRefunded, deposit: b.deposit,
      depositStatus: b.deposit ? (b.depositPaid ? 'recibido' : (b.depositStatus || 'esperando')) : null, releaseKey: b.releaseKey || '', holdUntil: eff(b) === 'hold' && b.depositStatus !== 'enviado' ? b.holdUntil : null,
      stillFree: eff(b) !== 'expired' || (hoursUntil(b) > 0 && slots(b.date, b.dur, b.bid).includes(b.start)),
      needsConsent: cat.needsConsent(b.serviceId), consentSigned: !!b.consentId || consents.some(x => x.bookingId === b.bid)
    }));
    const visits = all.filter(b => ['done', 'paid'].includes(b.status));
    const history = visits.slice().reverse().map(b => ({ id: b.bid, note: b.clientNote || '', feelIn: b.feelIn || 0, feelOut: b.feelOut || 0, serviceId: b.serviceId, serviceName: label(cat.SVC[b.serviceId]) || b.serviceName, category: b.category, date: b.date }));
    const last = visits[visits.length - 1];
    let rebook = null;
    if (last && !live.length && cat.SVC[last.serviceId] && !cat.SVC[last.serviceId].off && cat.SVC[last.serviceId].web) { const days = cat.REBOOK_DAYS[last.category] || 30; rebook = { serviceId: last.serviceId, serviceName: label(cat.SVC[last.serviceId]) || last.serviceName, due: addDays(last.date, days) }; }
    const photos = Object.entries(col('photos')).map(([pid, p]) => ({ pid, ...p })).filter(p => p.clientId === id && p.shared).sort((a, b) => String(a.at || '').localeCompare(String(b.at || ''))).map(p => ({ src: p.data.startsWith('data:image/svg') ? p.data : `/api/c/${c.portalToken}/photo/${p.pid}`, bookingId: p.bookingId || '', kind: p.kind, date: (p.at || p.createdAt || '').slice(0, 10) }));
    const pkgs = Object.values(col('cpackages')).filter(p => p.clientId === id && p.used < p.sessions).map(p => ({ name: p.name, used: p.used, sessions: p.sessions }));
    const mb = Object.values(col('memberships')).find(m => m.clientId === id && m.status === 'activa');
    const careCat = last && last.category;
    return {
      client: { name: c.name, first: (c.name || '').split(' ')[0], email: c.email || '', phone: c.phone || '', since: (c.createdAt || '').slice(0, 10), lang: c.lang === 'en' ? 'en' : 'es', flags: (c.flags || []).filter(f => cat.HEALTH.includes(f)) },
      address: S.address || '171 W 230th St, Suite 107, Bronx, NY 10463', today: t0,
      upcoming, history, rebook, photos, packages: pkgs,
      membership: mb ? { name: 'Membresía Parlour', perks: '1 Facial de Rostro al mes y 10% en productos', perksEn: '1 signature facial a month and 10% off products', usedThisMonth: mb.lastUsedMonth === t0.slice(0, 7) } : null,
      note: c.sharedNote || '',
      plan: c.plan && c.plan.goal ? { goal: c.plan.goal, total: +c.plan.total || 0, done: visits.filter(b => b.date >= (c.plan.from || '')).length } : null,
      ask: (b => b ? { id: b.bid, when: feelAsk(b), serviceId: b.serviceId, serviceName: b.serviceName } : null)(all.find(b => feelAsk(b))),
      aftercare: careCat && AFTERCARE[careCat] ? { serviceId: last.serviceId, itemsEn: AFTERCARE_EN[careCat], service: label(cat.SVC[last.serviceId]) || last.serviceName, date: last.date, items: AFTERCARE[careCat] } : null,
      policy: { refundHours: S.refundHours || 24, deposit: depositOn() ? +S.deposit : 0, zelle: zelle() },
      whatsapp: '13474795229'
    };
  }

  // ---- rutas ----
  const handler = async function handle(req, res, url) {
    const p = url.pathname;
    cat.applyHours(settings().closedDays, settings().hours);
    cat.applyCatalog(settings().services);   // precios y servicios que María cambió en el programa

    if (p === '/reservar' || p === '/reservar/') return send(res, 200, fs.readFileSync(path.join(PUB, 'reservar.html')), 'text/html; charset=utf-8');
    if (p.startsWith('/pub/')) {
      const f = path.join(PUB, 'pub', path.basename(p));
      if (!fs.existsSync(f)) return send(res, 404, 'No encontrado', 'text/plain; charset=utf-8');
      const type = f.endsWith('.svg') ? 'image/svg+xml' : f.endsWith('.png') ? 'image/png' : f.endsWith('.jpg') ? 'image/jpeg' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=604800' }); return res.end(fs.readFileSync(f));
    }
    { const q = p.match(/^\/regalo\/([A-Za-z0-9_-]{8,64})\/?$/);   // la tarjeta de regalo, dentro de su sobre
      if (q) {
        const g = Object.values(col('giftcards')).find(x => x.kind !== 'bono' && [x.giftToken, x.giftToken0].some(t => t && t.length === q[1].length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(q[1]))));
        if (!g) return send(res, 404, 'Este regalo no está disponible. Escríbenos y te ayudamos: (347) 479-5229.', 'text/plain; charset=utf-8', { 'x-robots-tag': 'noindex' });
        const monto = '$' + Number(g.amount || 0).toLocaleString('en-US'), h = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const d = { para: g.recipient || '', de: g.buyer || '', que: g.service || monto, monto: !g.service, codigo: g.code, mensaje: g.message || '', tel: settings().zellePhone || '(347) 479-5229' };
        const base = 'https://' + (req.headers['x-forwarded-host'] || req.headers.host), t = h(`${d.para.trim().split(/\s+/)[0] || 'Hola'}, tienes un regalo`);
        const og = `<meta property="og:type" content="website"><meta property="og:site_name" content="mt aesthetics"><meta property="og:title" content="${t}"><meta property="og:description" content="Tócalo para abrirlo."><meta property="og:image" content="${h(base)}/pub/regalo-sobre.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">`;
        const html = fs.readFileSync(path.join(PUB, 'regalo.html'), 'utf8').replace('<!--OG-->', () => og).replace('/*REGALO*/null/*FIN*/', () => JSON.stringify(d).replace(/</g, '\\u003c').replace(/[\u2028\u2029]/g, ' '));
        return send(res, 200, html, 'text/html; charset=utf-8', { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' });
      } }
    let m = p.match(/^\/c\/([A-Za-z0-9_-]{20,})\/?$/);
    if (m) return send(res, 200, fs.readFileSync(path.join(PUB, 'cliente.html')), 'text/html; charset=utf-8', { 'x-robots-tag': 'noindex' });
    m = p.match(/^\/c\/([A-Za-z0-9_-]{20,})\/manifest\.webmanifest$/);
    if (m) return send(res, 200, { name: 'MT Aesthetics', short_name: 'MT Parlour', start_url: `/c/${m[1]}`, scope: `/c/${m[1]}`, display: 'standalone', background_color: '#F4EFE6', theme_color: '#1F2D24', icons: [{ src: '/pub/app-icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/pub/app-icon-512.png', sizes: '512x512', type: 'image/png' }] }, 'application/manifest+json');

    if (p === '/api/public/catalog') {
      return send(res, 200, { cats: cat.CATS.filter(c => cat.SERVICES.some(s => s.cat === c && s.web)), services: cat.SERVICES.filter(s => s.id !== 'consulta' && s.web).map(svcPublic).concat([svcPublic(cat.SVC['consulta'])]), health: cat.HEALTH, hours: cat.HOURS, policy: { deposit: settings().deposit, refundHours: settings().refundHours, daysAhead: BOOK_DAYS_AHEAD }, deposit: depositOn() ? { amount: +settings().deposit, zelle: zelle(), policy: POLICY(settings()), minutes: HOLD_MIN } : null, open: settings().onlineBooking !== false, today: ymdNY() }, undefined, { 'access-control-allow-origin': '*' });   // mtaesthetics.org lee de aquí servicios y horario
    }
    if (p === '/api/public/slots') {
      const s = cat.SVC[url.searchParams.get('service')], date = url.searchParams.get('date') || '';
      if (!s || !isDate(date)) return send(res, 400, { error: 'bad_request' });
      return send(res, 200, { date, slots: slots(date, s.dur) });
    }
    if (p === '/api/public/zelle' && req.method === 'POST') {   // la clienta avisa que ya mandó el depósito
      if (limited(req, 'zelle', 30, 10)) return send(res, 429, { error: 'Demasiadas solicitudes.' });
      let b; try { b = JSON.parse(await readBody(req, 2000)); } catch { return send(res, 400, { error: 'bad_request' }); }
      const bk = col('bookings')[b.b];
      if (!keyOk(bk, b.k)) return send(res, 404, { error: 'No encontramos esa reserva.' });
      if (!['hold', 'expired', 'confirmed'].includes(bk.status)) return send(res, 409, { error: 'Esa cita ya no está activa. Escríbenos por WhatsApp.' });
      // si se le pasó el tiempo, la hora pudo quedar libre y tomarla otra clienta
      if (eff(bk) === 'expired' && !slots(bk.date, bk.dur, b.b).includes(bk.start))
        return send(res, 409, { error: 'Se pasó el tiempo y esa hora ya se ocupó. Escríbele a María por WhatsApp con tu comprobante del Zelle y te busca otra hora enseguida.' });
      markSent(b.b);
      const tk = ensureToken(bk.clientId); commit();
      return send(res, 200, { ok: true, status: bk.status, portal: `/c/${tk}`, deposit: depositPublic(bk) });
    }
    if (p === '/api/public/estado' && req.method === 'GET') {   // por si la clienta recarga la página
      if (limited(req, 'estado', 60, 10)) return send(res, 429, { error: 'Demasiadas solicitudes.' });
      const bk = col('bookings')[url.searchParams.get('b') || ''];
      if (!keyOk(bk, url.searchParams.get('k') || '')) return send(res, 404, { error: 'No encontramos esa reserva.' });
      const tk = ensureToken(bk.clientId); commit();
      return send(res, 200, { ok: true, status: eff(bk), portal: `/c/${tk}`, deposit: depositPublic(bk),
        booking: { serviceName: bk.serviceName, dur: bk.dur, date: bk.date, start: bk.start } });
    }
    if (p === '/api/public/liberar' && req.method === 'POST') {   // se arrepintió: suelta la hora
      let b; try { b = JSON.parse(await readBody(req, 2000)); } catch { return send(res, 400, { error: 'bad_request' }); }
      const bk = col('bookings')[b.b];
      if (bk && bk.status === 'hold' && !bk.depositPaid && keyOk(bk, b.k)) {
        bk.status = 'expired'; bk.released = true; bk.holdUntil = new Date().toISOString();
        bk.log = [...(bk.log || []), { at: new Date().toISOString(), by: 'web', text: 'La clienta soltó la hora sin mandar el depósito' }];
        skipReminders(b.b); commit();
      }
      return send(res, 200, { ok: true });
    }
    if (p === '/api/public/days') {   // qué días tienen horario libre (para pintar el calendario)
      const s = cat.SVC[url.searchParams.get('service')]; if (!s) return send(res, 400, { error: 'bad_request' });
      const t0 = ymdNY(), out = {};
      for (let i = 0; i <= BOOK_DAYS_AHEAD; i++) { const d = addDays(t0, i); out[d] = slots(d, s.dur).length; }
      return send(res, 200, { days: out });
    }
    if (p === '/api/public/book' && req.method === 'POST') {
      if (limited(req, 'book', 8, 60)) return send(res, 429, { error: 'Demasiados intentos. Intenta más tarde o escríbenos por WhatsApp.' });
      let b; try { b = JSON.parse(await readBody(req, 20000)); } catch { return send(res, 400, { error: 'bad_request' }); }
      if (b.website) return send(res, 200, { ok: true });   // trampa para bots
      if (settings().onlineBooking === false) return send(res, 403, { error: 'Las reservas en línea están en pausa. Escríbele a María por WhatsApp para agendar.' });
      const s = cat.SVC[b.serviceId]; const name = str(b.name, 80), phone = str(b.phone, 30), email = str(b.email, 120);
      if (!s || s.off || !s.web || !isDate(b.date) || !isHM(b.start)) return send(res, 400, { error: 'Falta escoger el servicio, el día o la hora.' });
      if (name.length < 2 || digits(phone).length < 10) return send(res, 400, { error: 'Escribe tu nombre y un teléfono de 10 dígitos.' });
      if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return send(res, 400, { error: 'Revisa tu correo.' });
      if (!b.agree) return send(res, 400, { error: 'Acepta la política de citas para continuar.' });
      const flags = (Array.isArray(b.flags) ? b.flags : []).filter(f => cat.HEALTH.includes(f));
      const cf = cat.contraFor(s.id, flags);
      if (cf.block.length) return send(res, 409, { error: `Por tu salud, este servicio no se puede reservar en línea: ${cf.block[0].why}. Escríbele a María por WhatsApp y te recomienda una alternativa.`, contra: true });
      if (!slots(b.date, s.dur).includes(b.start)) return send(res, 409, { error: 'Ese horario se acaba de ocupar. Escoge otro, por favor.' });
      let cid = findClient(phone, email);
      if (cid) { const c = col('clients')[cid]; if (email && !c.email) c.email = email; if (flags.length) c.flags = [...new Set([...(c.flags || []), ...flags])]; }
      else { cid = 'c-' + uid(); col('clients')[cid] = { name, phone, email, ig: '', birthday: '', skinType: '', flags, notes: '', tags: [], source: 'web', referredBy: '', credit: 0, marketingOk: false, createdAt: new Date().toISOString() }; }
      if (b.lang === 'en') col('clients')[cid].lang = 'en';   // reservó en inglés: los mensajes de María le salen en inglés
      const tk = ensureToken(cid), S = settings(), bid = 'b-' + uid();
      const dep = depositOn();
      const booking = { serviceId: s.id, serviceName: s.name, category: s.cat, dur: s.dur, priceFrom: s.price, date: b.date, start: b.start, clientId: cid, client: { name: col('clients')[cid].name, phone, email }, flags, note: str(b.note, 500), status: dep ? 'hold' : 'confirmed', holdUntil: dep ? new Date(Date.now() + HOLD_MIN * 60e3).toISOString() : null, deposit: dep ? +S.deposit : 0, depositPaid: false, depositStatus: dep ? 'esperando' : null, depositMethod: dep ? 'Zelle' : '', releaseKey: token(), source: 'web', staffId: 'mt', createdAt: new Date().toISOString(), log: [{ at: new Date().toISOString(), by: 'web', text: dep ? `Reserva web apartada ${HOLD_MIN} min · esperando el depósito por Zelle` : 'Reserva web confirmada' }] };
      col('bookings')[bid] = booking; addReminders(bid, booking); commit();
      notify(dep ? 'apartada' : 'booked', col('clients')[cid], booking);
      return send(res, 200, { ok: true, bookingId: bid, status: booking.status, portal: `/c/${tk}`, needsConsent: cat.needsConsent(s.id), warn: cf.warn.map(w => w.why),
        deposit: dep ? { ...depositPublic(booking), key: booking.releaseKey } : null });
    }

    m = p.match(/^\/api\/c\/([A-Za-z0-9_-]{20,})(\/[a-z]+)?(?:\/([A-Za-z0-9_-]{1,40}))?$/);
    if (m) {
      if (limited(req, 'portal', 120, 10)) return send(res, 429, { error: 'Demasiadas solicitudes.' });
      const who = clientByToken(m[1]); if (!who) return send(res, 404, { error: 'Este enlace no es válido. Pídele uno nuevo a María por WhatsApp.' });
      const { id, c } = who, action = m[2] || '';
      if (!action && req.method === 'GET') return send(res, 200, profile(id, c));
      if (action === '/photo' && req.method === 'GET') {   // sus fotos van aparte: la app abre rápido y el teléfono las guarda
        const ph = col('photos')[m[3]], d = ph && ph.clientId === id && ph.shared && /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(ph.data || '');
        if (!d) return send(res, 404, { error: 'not_found' });
        res.writeHead(200, { 'content-type': d[1], 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' }); return res.end(Buffer.from(d[2], 'base64'));
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'method' });
      let body; try { body = JSON.parse(await readBody(req, 20000)); } catch { return send(res, 400, { error: 'bad_request' }); }
      const bk = body.bookingId && col('bookings')[body.bookingId];
      const mine = bk && bk.clientId === id;
      // al reservar, cambiar, cancelar o firmar se guarda el idioma de su teléfono: los mensajes de María le salen en ese idioma
      if (['/book', '/reschedule', '/cancel', '/consent'].includes(action) && ['es', 'en'].includes(body.lang)) c.lang = body.lang;
      if (action === '/cancel') {
        if (!mine || !['confirmed', 'hold'].includes(eff(bk))) return send(res, 400, { error: 'No se encontró esa cita.' });
        if (hoursUntil(bk) < (settings().refundHours || 24)) return send(res, 409, { error: `Faltan menos de ${settings().refundHours || 24} horas. Para cancelar, escríbele a María por WhatsApp.` });
        bk.status = 'cancelled'; bk.cancelledAt = new Date().toISOString(); bk.cancelledBy = 'clienta'; skipReminders(body.bookingId); commit(); notify('cancelled', c, bk);
        return send(res, 200, profile(id, c));
      }
      if (action === '/reschedule') {
        if (!mine || !['confirmed', 'hold'].includes(eff(bk))) return send(res, 400, { error: 'No se encontró esa cita.' });
        if (hoursUntil(bk) < (settings().refundHours || 24)) return send(res, 409, { error: `Faltan menos de ${settings().refundHours || 24} horas. Para cambiarla, escríbele a María por WhatsApp.` });
        if (!isDate(body.date) || !isHM(body.start) || !slots(body.date, bk.dur, body.bookingId).includes(body.start)) return send(res, 409, { error: 'Ese horario no está libre.' });
        bk.rescheduledFrom = `${bk.date} ${bk.start}`; bk.date = body.date; bk.start = body.start; bk.confirmSentAt = null; skipReminders(body.bookingId); addReminders(body.bookingId, bk); commit(); notify('rescheduled', c, bk);
        return send(res, 200, profile(id, c));
      }
      if (action === '/feel') {   // cómo llega y cómo se va, del 1 (con un nudo) al 5 (en calma)
        const q = mine && feelAsk(bk), v = Math.round(+body.v);
        if (!q || q !== body.when || !(v >= 1 && v <= 5)) return send(res, 409, { error: 'Eso ya no se puede contestar.' });
        bk[q === 'antes' ? 'feelIn' : 'feelOut'] = v; commit();
        return send(res, 200, profile(id, c));
      }
      if (action === '/slots') {
        const s = cat.SVC[body.serviceId] || (mine && cat.SVC[bk.serviceId]);
        if (!s || !isDate(body.date)) return send(res, 400, { error: 'bad_request' });
        return send(res, 200, { slots: slots(body.date, s.dur, mine ? body.bookingId : undefined) });
      }
      if (action === '/consent') {
        if (!mine || !cat.needsConsent(bk.serviceId)) return send(res, 400, { error: 'No se encontró esa cita.' });
        const sig = str(body.signature, 80);
        if (sig.length < 3 || !body.agree) return send(res, 400, { error: 'Escribe tu nombre completo y marca la casilla.' });
        const xid = 'x-' + uid(), s = cat.SVC[bk.serviceId];
        col('consents')[xid] = { clientId: id, clientName: c.name, bookingId: body.bookingId, serviceId: s.id, serviceName: s.name, text: body.lang === 'en' ? cat.consentTextEn(s, c.name) : cat.consentText(s, c.name), lang: body.lang === 'en' ? 'en' : 'es', signature: sigSvg(sig), typedName: sig, signedAt: new Date().toISOString(), via: 'app de la clienta', medicalAuth: !!body.medicalAuth };
        bk.consentId = xid; commit();
        return send(res, 200, profile(id, c));
      }
      if (action === '/consenttext') {
        if (!mine) return send(res, 400, { error: 'bad_request' });
        return send(res, 200, { text: (body.lang === 'en' ? cat.consentTextEn : cat.consentText)(cat.SVC[bk.serviceId], c.name) });
      }
      if (action === '/book') {   // reservar desde la app: ya sabemos quién es
        if (settings().onlineBooking === false) return send(res, 403, { error: 'Las reservas en línea están en pausa. Escríbele a María por WhatsApp para agendar.' });
        const s = cat.SVC[body.serviceId];
        if (s && (s.off || !s.web)) return send(res, 409, { error: 'Ese servicio ya no está disponible. Escoge otro o escríbele a María.' });
        if (!s || !isDate(body.date) || !isHM(body.start)) return send(res, 400, { error: 'Falta el día o la hora.' });
        // ella ve lo que ya había marcado y lo corrige: vale lo que diga hoy, y lo que quitó queda anotado para María
        const was = (c.flags || []).filter(f => cat.HEALTH.includes(f)), now = Array.isArray(body.flags) ? body.flags.filter(f => cat.HEALTH.includes(f)) : was, off = was.filter(f => !now.includes(f));
        const cf = cat.contraFor(s.id, now);
        if (cf.block.length) return send(res, 409, { error: `Por tu salud, este servicio no se puede reservar en línea: ${cf.block[0].why}. Escríbele a María por WhatsApp y te recomienda una alternativa.`, contra: true });
        if (!slots(body.date, s.dur).includes(body.start)) return send(res, 409, { error: 'Ese horario se acaba de ocupar.' });
        const bid = 'b-' + uid(), S = settings();
        const dep = depositOn();
        const booking = { serviceId: s.id, serviceName: s.name, category: s.cat, dur: s.dur, priceFrom: s.price, date: body.date, start: body.start, clientId: id, client: { name: c.name, phone: c.phone, email: c.email }, flags: now, note: '', status: dep ? 'hold' : 'confirmed', holdUntil: dep ? new Date(Date.now() + HOLD_MIN * 60e3).toISOString() : null, deposit: dep ? +S.deposit : 0, depositPaid: false, depositStatus: dep ? 'esperando' : null, depositMethod: dep ? 'Zelle' : '', releaseKey: token(), source: 'app', staffId: 'mt', createdAt: new Date().toISOString(), log: [{ at: new Date().toISOString(), by: 'app', text: dep ? `Reserva desde su app apartada ${HOLD_MIN} min · esperando el depósito por Zelle` : 'Reserva desde su app confirmada' }] };
        if (off.length) booking.log.push({ at: new Date().toISOString(), by: 'app', text: `Dice que ya no le aplica: ${off.join(', ')}` });
        c.flags = [...(c.flags || []).filter(f => !cat.HEALTH.includes(f)), ...now];
        col('bookings')[bid] = booking; addReminders(bid, booking); commit();
        notify(dep ? 'apartada' : 'booked', c, booking);
        return send(res, 200, { ...profile(id, c), deposit: dep ? { ...depositPublic(booking), key: booking.releaseKey, bookingId: bid } : null });
      }
      return send(res, 404, { error: 'not_found' });
    }
    return null;   // no es una ruta pública
  };
  return handler;
};
