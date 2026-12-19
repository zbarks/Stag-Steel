// =============================================================
//  POST /api/portal-label-quote   { ids: [orderId, ...] }
//  Prices the labels. Spends nothing.
//  Protected by middleware.js (HTTP Basic Auth).
//  Designed by Barker Digital
// =============================================================
const { sb, UUID_RE, ORDERS_TABLE } = require('./_portal');
const P = require('./_p2g');

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const ids = Array.isArray(body && body.ids) ? body.ids.filter((i) => UUID_RE.test(String(i))).slice(0, 30) : [];
    const svc = P.svcOf(body && body.service);
    if (!ids.length) return res.status(400).json({ error: 'No orders chosen.' });
    if (!P.configured()) return res.status(503).json({ error: 'Parcel2Go is not set up on this site yet.' });
    if (!P.SENDER.Phone) return res.status(503).json({ error: 'The sender phone number is not set (P2G_SENDER_PHONE).' });

    try {
        const rows = await sb(`${ORDERS_TABLE}?id=in.(${ids.map(encodeURIComponent).join(',')})&select=*`);
        const byId = {};
        (rows || []).forEach((r) => { byId[r.id] = r; });
        const items = await Promise.all(ids.map(async (id) => {
            const o = byId[id];
            if (!o) return { id, error: 'Order not found.' };
            const contents = (Array.isArray(o.items) ? o.items : []).map((i) => (i.quantity || 1) + ' x ' + i.name).join(', ');
            const base = { id, contents, name: o.customer_name || o.shipping_name || o.customer_email || 'Customer', postcode: ((o.shipping_address || {}).postal_code) || '' };
            if (o.p2g_order_id) return Object.assign(base, { error: 'A label has already been bought for this order.' });
            try {
                const q = await P.quoteFor(o, svc);
                const check = await P.p2g('/orders/verify', { method: 'POST', body: await P.buildOrder(o, q) });
                const errs = (check && check.Errors) || [];
                if (errs.length) throw new Error('Parcel2Go would reject this: ' + errs.map((e) => e.Error || e.Description || e.Name || JSON.stringify(e)).join('; '));
                return Object.assign(base, { boxes: q.boxes, size: P.SIZES[q.size].label, weightKg: q.parcel.Weight, service: q.serviceName, pricePence: q.pricePence });
            } catch (e) { return Object.assign(base, { error: e.message }); }
        }));
        const totalPence = items.reduce((s, i) => s + (i.pricePence || 0), 0);
        const bal = await P.balance();
        return res.status(200).json({ service: svc, items, totalPence, balancePence: bal, sender: { name: P.SENDER.Organisation, address: P.SENDER.Property + ', ' + P.SENDER.Town + ' ' + P.SENDER.Postcode } });
    } catch (err) {
        console.error('[portal-label-quote]', err && err.message);
        return res.status(500).json({ error: 'Could not get prices. ' + (err && err.message || '') });
    }
};
