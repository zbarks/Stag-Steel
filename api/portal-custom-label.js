// =============================================================
//  POST /api/portal-custom-label
//   { action:'check', name, line1, line2, city, postcode, boxes }
//        -> checks the postcode, asks Parcel2Go to verify the address and
//           prices it. Spends nothing.
//   { action:'buy', ...same fields, expectedTotalPence }
//        -> buys it from PrePay (price re-checked first).
//  Designed by Barker Digital
// =============================================================
const crypto = require('crypto');
const { sb } = require('./_portal');
const P = require('./_p2g');

const TABLE = 'stag_steel_custom_labels';

function clean(b) {
    const s = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
    const boxes = Math.min(6, Math.max(1, parseInt(b.boxes, 10) || 1));
    return {
        name: s(b.name, 60), boxes,
        address: { line1: s(b.line1, 60), line2: s(b.line2, 60), city: s(b.city, 40), state: '', postal_code: s(b.postcode, 10).toUpperCase(), country: 'GB' },
    };
}

async function postcodeInfo(pc) {
    try {
        const r = await fetch('https://api.postcodes.io/postcodes/' + encodeURIComponent(pc.replace(/\s+/g, '')));
        if (r.status === 404) return { valid: false };
        const j = await r.json();
        const x = j && j.result;
        if (!x) return { valid: false };
        return { valid: true, town: x.admin_district || x.parish || '', region: x.region || x.country || '', country: x.country || '' };
    } catch (_) { return { valid: null }; }
}

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch (_) { b = {}; } }
    b = b || {};
    if (!P.configured() || !P.SENDER.Phone) return res.status(503).json({ error: 'Parcel2Go is not set up on this site yet.' });
    const c = clean(b);
    if (!c.name || !c.address.line1 || !c.address.city || !c.address.postal_code) return res.status(400).json({ error: 'Fill in name, address line 1, town and postcode.' });

    const o = { id: crypto.randomUUID(), shipping_name: c.name, customer_name: c.name, shipping_address: c.address, boxes: c.boxes, items: [], amount_total: 2000 };
    try {
        const pc = await postcodeInfo(c.address.postal_code);
        if (pc.valid === false) return res.status(400).json({ error: 'That postcode was not found. Check it and try again.' });

        const q = await P.quoteFor(o);
        const order = await P.buildOrder(o, q);
        const check = await P.p2g('/orders/verify', { method: 'POST', body: order });
        const errs = (check && check.Errors) || [];
        if (errs.length) return res.status(400).json({ error: 'Parcel2Go would reject this address: ' + errs.map((e) => e.Error || e.Description || e.Name || JSON.stringify(e)).join('; ') });

        const a = q.to;
        const shown = [a.ContactName, [a.Property, a.Street !== a.Property ? a.Street : ''].filter(Boolean).join(', '), a.Town, a.Postcode].filter(Boolean);
        const bal = await P.balance();
        const base = { shown, postcodeArea: [pc.town, pc.region].filter(Boolean).join(', '), service: q.serviceName, boxes: c.boxes, pricePence: q.pricePence, balancePence: bal };
        if (b.action !== 'buy') return res.status(200).json(base);

        // ---- buy ----
        if (Number(b.expectedTotalPence) !== q.pricePence) return res.status(409).json({ error: 'The price is £' + (q.pricePence / 100).toFixed(2) + ', not what you confirmed. Nothing was bought.' });
        if (bal < q.pricePence) return res.status(402).json({ error: 'Not enough PrePay balance (£' + (bal / 100).toFixed(2) + ' available, £' + (q.pricePence / 100).toFixed(2) + ' needed). Nothing was bought.' });
        await sb(TABLE, { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ id: o.id, name: c.name, address: c.address, boxes: c.boxes }) });
        let step = 'creating the order';
        try {
            const created = await P.p2g('/orders', { method: 'POST', body: order });
            if (!created.OrderId || !created.Hash) throw new Error('Parcel2Go did not return an order id.');
            if (Math.round(Number(created.TotalPrice) * 100) !== q.pricePence) throw new Error('Price changed at checkout. Nothing was charged.');
            step = 'paying with PrePay';
            let payPath = '/orders/' + encodeURIComponent(created.OrderId) + '/paywithprepay?hash=' + encodeURIComponent(created.Hash);
            const link = created.Links && (created.Links.PayWithPrePay || created.Links.paywithprepay);
            if (typeof link === 'string' && link.indexOf('/api/') > -1) payPath = link.slice(link.indexOf('/api/') + 4);
            await P.p2g(payPath, { method: 'POST' });
            await sb(TABLE + '?id=eq.' + o.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ p2g_order_id: String(created.OrderId), p2g_hash: created.Hash, label_service: q.serviceName, label_cost: q.pricePence }) });
            let tracking = null;
            try {
                tracking = P.findTracking(await P.p2g('/orders/' + encodeURIComponent(created.OrderId) + '/parcelnumbers?hash=' + encodeURIComponent(created.Hash), { method: 'POST' }))[0] || null;
                if (tracking) await sb(TABLE + '?id=eq.' + o.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ tracking_number: tracking }) });
            } catch (_) { /* optional */ }
            return res.status(200).json(Object.assign(base, { bought: true, id: o.id, tracking }));
        } catch (e) {
            console.error('[portal-custom-label]', step, e.status, e.message);
            return res.status(502).json({ error: 'Failed while ' + step + ': ' + e.message });
        }
    } catch (err) {
        console.error('[portal-custom-label]', err && err.message);
        return res.status(500).json({ error: err && err.message || 'Something went wrong.' });
    }
};
