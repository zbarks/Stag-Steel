// =============================================================
//  Parcel2Go helpers for the /portal label buying routes.
//  Server only. Needs P2G_CLIENT_ID and P2G_CLIENT_SECRET in Vercel.
//  The sender phone lives in P2G_SENDER_PHONE (not in this public repo).
//  Designed by Barker Digital
// =============================================================

const BASE = process.env.P2G_BASE || 'https://www.parcel2go.com';

// Where parcels are sent from (dropped at a Post Office).
const SENDER = {
    Organisation: process.env.P2G_SENDER_ORG || 'Stag and Steel',
    ContactName: process.env.P2G_SENDER_NAME || 'Stag and Steel',
    Email: process.env.P2G_SENDER_EMAIL || 'help@stagandsteel.co.uk',
    Phone: process.env.P2G_SENDER_PHONE || '',
    Property: process.env.P2G_SENDER_PROPERTY || '9 Drummond Place',
    Street: process.env.P2G_SENDER_STREET || 'Drummond Place',
    Town: process.env.P2G_SENDER_TOWN || 'Edinburgh',
    Postcode: process.env.P2G_SENDER_POSTCODE || 'EH3 6PH',
    CountryIsoCode: 'GBR',
};

// Parcel sizes. One box -> Royal Mail Small Parcel, two or more -> Medium.
// Weight is a rough estimate per box; change P2G_BOX_KG in Vercel to tune it.
const BOX_KG = Number(process.env.P2G_BOX_KG) || 1;
const SIZES = {
    small: { match: /^Royal Mail 48 Tracked Small$/i, length: 30, width: 20, height: 10, label: 'Small Parcel' },
    medium: { match: /^Royal Mail 48 Tracked Medium$/i, length: 40, width: 30, height: 20, label: 'Medium Parcel' },
};

function sizeFor(boxes) { return boxes > 1 ? 'medium' : 'small'; }
// Royal Mail service speed: '48' (Tracked 48, the default) or '24' (Tracked 24).
function svcOf(v) { return String(v) === '24' ? '24' : '48'; }
function matchFor(size, svc) { return new RegExp('^Royal Mail ' + svcOf(svc) + ' Tracked ' + (size === 'medium' ? 'Medium' : 'Small') + '$', 'i'); }
// One box is about 25 x 13 x 8 cm (9.8 x 5 x 3 in). Two boxes sit side by side,
// extra pairs stack on top.
function parcelFor(boxes) {
    const weight = Math.min(20, Math.max(0.5, Math.round(boxes * BOX_KG * 100) / 100));
    const wide = boxes > 1 ? 2 : 1;
    return { Weight: weight, Length: 25, Width: 13 * wide, Height: 8 * Math.ceil(boxes / wide) };
}

function configured() {
    return !!(process.env.P2G_CLIENT_ID && process.env.P2G_CLIENT_SECRET);
}

let tokenCache = null;
async function token() {
    if (tokenCache && tokenCache.exp > Date.now() + 30000) return tokenCache.value;
    if (!configured()) throw new Error('Parcel2Go is not set up on this site yet.');
    const resp = await fetch(BASE + '/auth/connect/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'client_credentials',
            scope: process.env.P2G_SCOPE || 'public-api payment',
            client_id: process.env.P2G_CLIENT_ID,
            client_secret: process.env.P2G_CLIENT_SECRET,
        }),
    });
    const j = await resp.json().catch(() => ({}));
    if (!resp.ok || !j.access_token) throw new Error('Could not sign in to Parcel2Go.');
    tokenCache = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
    return tokenCache.value;
}

async function p2g(path, opts) {
    const t = await token();
    const o = opts || {};
    const resp = await fetch(BASE + '/api' + path, {
        method: o.method || 'GET',
        headers: Object.assign({ Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, o.headers || {}),
        body: o.body ? JSON.stringify(o.body) : undefined,
    });
    const text = await resp.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (!resp.ok) {
        const msg = (data && data.Errors && data.Errors.map((e) => e.Error || e.Description || e.Name).join('; ')) ||
            (data && data.Message) || (typeof data === 'string' && data) || ('Parcel2Go error ' + resp.status);
        const err = new Error(msg);
        err.status = resp.status;
        err.data = data;
        throw err;
    }
    return data;
}

async function balance() {
    const d = await p2g('/me/prepay/balance');
    return Math.round(Number(d && d.Balance) * 100);
}

// ---------- order helpers ----------
function boxesOf(o) {
    if (o.boxes) return Number(o.boxes);
    let units = 0;
    (Array.isArray(o.items) ? o.items : []).forEach((i) => { units += Number(i.quantity) || 0; });
    if (o.packaging === 'separate') return Math.max(1, units);
    const SLOTS = { 'stag-opener': 2, 'dog-chew': 2, 'the-bundle': 4 };
    let slots = 0;
    Object.keys(o.skus || {}).forEach((k) => { slots += (SLOTS[k] || 2) * (Number(o.skus[k]) || 0); });
    return Math.max(1, Math.ceil((slots || units * 2) / 12));
}

function deliveryAddress(o) {
    const a = o.shipping_address || {};
    const country = String(a.country || 'GB').toUpperCase();
    if (country !== 'GB' && country !== 'GBR') throw new Error('Not a UK address (' + country + '). Buy this label on Parcel2Go directly.');
    if (!a.line1 || !a.postal_code) throw new Error('Address is incomplete.');
    // Parcel2Go wants a house/building and a street. Many UK addresses (islands,
    // farms, villages) have no street, so split what we have sensibly.
    let prop = String(a.line1).trim(), street = String(a.line2 || '').trim();
    if (!street) {
        let m;
        if (prop.indexOf(',') > -1) { const i = prop.indexOf(','); street = prop.slice(i + 1).trim(); prop = prop.slice(0, i).trim(); }
        else if ((m = prop.match(/^(\d+[a-z]?(?:\s*-\s*\d+)?)\s+(.+)$/i))) { prop = m[1]; street = m[2]; }
        else street = prop;
    }
    return {
        ContactName: String(o.shipping_name || o.customer_name || '').slice(0, 60) || 'Customer',
        Email: o.customer_email || SENDER.Email,
        Phone: o.customer_phone || SENDER.Phone,
        Property: prop.slice(0, 60),
        Street: street.slice(0, 60),
        Town: a.city || '',
        County: a.state || '',
        Postcode: String(a.postal_code).toUpperCase().trim(),
        CountryIsoCode: 'GBR',
    };
}

// Price one order and pick the Royal Mail Tracked 48 (or 24) drop-off service.
async function quoteFor(o, svc) {
    const boxes = boxesOf(o);
    const size = sizeFor(boxes);
    const parcel = parcelFor(boxes);
    const to = deliveryAddress(o);
    const value = Math.max(1, Math.round((Number(o.amount_subtotal != null ? o.amount_subtotal : o.amount_total) || 0) / 100));
    const q = await p2g('/quotes', {
        method: 'POST',
        body: {
            CollectionAddress: { Country: 'GBR', Property: SENDER.Property, Postcode: SENDER.Postcode, Town: SENDER.Town },
            DeliveryAddress: { Country: 'GBR', Property: to.Property, Postcode: to.Postcode, Town: to.Town || 'UK' },
            Parcels: [Object.assign({ Value: value }, parcel)],
        },
    });
    const hit = ((q && q.Quotes) || []).filter((x) => x.Service && x.Service.CollectionType === 'Shop' && matchFor(size, svc).test(String(x.Service.Name || '').trim()))
        .sort((a, b) => a.TotalPrice - b.TotalPrice)[0];
    if (!hit) throw new Error('No Royal Mail ' + svcOf(svc) + ' Tracked ' + SIZES[size].label + ' available for this address.');
    return {
        boxes, size, parcel, to, value,
        slug: hit.Service.Slug,
        serviceName: hit.Service.Name,
        pricePence: Math.round(hit.TotalPrice * 100),
    };
}

// Build the body for POST /orders (and /orders/verify) from a quote.
async function buildOrder(o, q) {
    let date = null;
    try {
        const cd = await p2g('/collectiondates/' + encodeURIComponent(q.slug) + '?' + new URLSearchParams({ 'collectionAddress.postcode': SENDER.Postcode, 'collectionAddress.country': 'GBR' }));
        const list = (cd && (cd.Dates || cd.CollectionDates)) || (Array.isArray(cd) ? cd : []);
        const first = list[0];
        date = first && (first.Date || first.CollectionDate || (typeof first === 'string' ? first : null));
    } catch (_) { /* optional for drop-off */ }
    const item = {
        Id: require('crypto').randomUUID(),
        Service: q.slug,
        Reference: String(o.id).slice(0, 8),
        CollectionAddress: SENDER,
        Parcels: [Object.assign({
            Id: require('crypto').randomUUID(),
            EstimatedValue: q.value,
            ContentsSummary: 'Antler barware',
            DeliveryAddress: q.to,
        }, { Weight: q.parcel.Weight, Length: q.parcel.Length, Width: q.parcel.Width, Height: q.parcel.Height })],
    };
    if (date) item.CollectionDate = date;
    return {
        Items: [item],
        CustomerDetails: { Email: SENDER.Email, Forename: 'Zach', Surname: 'Barker', Reference: String(o.id).slice(0, 8) },
    };
}

function findTracking(obj, out) {
    out = out || [];
    if (!obj || typeof obj !== 'object') return out;
    if (Array.isArray(obj)) { obj.forEach((x) => findTracking(x, out)); return out; }
    Object.keys(obj).forEach((k) => {
        if (/^TrackingNumber$/i.test(k) && obj[k]) out.push(String(obj[k]));
        else findTracking(obj[k], out);
    });
    return out;
}

// Which Royal Mail speed a bought label is, from its saved service name.
// 'Royal Mail 24 Tracked Medium' -> 'rm-tracked-24'. Null if unknown.
function serviceKeyFromLabel(name) {
    const m = String(name || '').match(/Royal Mail\s+(24|48)\s+Tracked/i);
    return m ? 'rm-tracked-' + m[1] : null;
}

// Ask Parcel2Go for the tracking number of a bought label. Null if not ready.
async function fetchTracking(row) {
    if (!row || !row.p2g_order_id) return null;
    const id = encodeURIComponent(row.p2g_order_id), h = encodeURIComponent(row.p2g_hash || '');
    try {
        const t = findTracking(await p2g('/orders/' + id + '/parcelnumbers?hash=' + h, { method: 'POST' }))[0];
        if (t) return t;
    } catch (_) { /* try the labels route next */ }
    try {
        const d = await p2g('/labels/' + id + '?referenceType=OrderId&detailLevel=Labels&labelMedia=Label4X6&labelFormat=PDF&hash=' + h);
        return findTracking(d)[0] || (JSON.stringify(d || {}).match(/"CourierTrackingNumbers":\["([^"]+)"/) || [])[1] || null;
    } catch (_) { return null; }
}

async function labelPdfs(orderId, hash) {
    const q = '?referenceType=OrderId&detailLevel=Labels&labelMedia=Label4X6&labelFormat=PDF&hash=' + encodeURIComponent(hash || '');
    const d = await p2g('/labels/' + encodeURIComponent(orderId) + q);
    const list = (d && d.Base64EncodedLabels) || [];
    if (!list.length) throw new Error('Parcel2Go has not returned a label yet.');
    return list;
}

module.exports = { buildOrder, SENDER, SIZES, configured, p2g, balance, boxesOf, quoteFor, deliveryAddress, findTracking, labelPdfs, sizeFor, parcelFor, svcOf, serviceKeyFromLabel, fetchTracking };
