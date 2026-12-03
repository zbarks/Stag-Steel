// =============================================================
//  POST /api/portal-label-tracking { ids } -> fetches and saves tracking
//  numbers for orders whose label is bought. Spends nothing.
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
    if (!ids.length) return res.status(400).json({ error: 'No orders chosen.' });
    const out = {};
    try {
        const rows = await sb(`${ORDERS_TABLE}?id=in.(${ids.join(',')})&select=id,p2g_order_id,p2g_hash,tracking_number`);
        for (const r of rows || []) {
            if (!r.p2g_order_id) continue;
            let t = r.tracking_number || null;
            const tried = [];
            if (!t) {
                try { t = P.findTracking(await P.p2g('/orders/' + encodeURIComponent(r.p2g_order_id) + '/parcelnumbers?hash=' + encodeURIComponent(r.p2g_hash || ''), { method: 'POST' }))[0] || null; } catch (e) { tried.push('parcelnumbers: ' + e.message); }
            }
            if (!t) {
                try {
                    const d = await P.p2g('/labels/' + encodeURIComponent(r.p2g_order_id) + '?referenceType=OrderId&detailLevel=Labels&labelMedia=Label4X6&labelFormat=PDF&hash=' + encodeURIComponent(r.p2g_hash || ''));
                    t = P.findTracking(d)[0] || (JSON.stringify(d || {}).match(/"CourierTrackingNumbers":\["([^"]+)"/) || [])[1] || null;
                } catch (e) { tried.push('labels: ' + e.message); }
            }
            if (t) await sb(`${ORDERS_TABLE}?id=eq.${r.id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ tracking_number: t }) });
            else console.error('[portal-label-tracking] none for', r.id, tried.join(' | '));
            out[r.id] = t;
        }
        return res.status(200).json({ tracking: out });
    } catch (err) {
        console.error('[portal-label-tracking]', err && err.message);
        return res.status(500).json({ error: 'Could not get tracking. ' + (err && err.message || '') });
    }
};
