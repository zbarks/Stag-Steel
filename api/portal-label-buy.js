// =============================================================
//  POST /api/portal-label-buy  { ids: [...], expectedTotalPence }
//  SPENDS MONEY from the Parcel2Go PrePay balance.
//  Re-prices server side and refuses if the total differs from what
//  was confirmed on screen, or the balance is too low.
//  Designed by Barker Digital
// =============================================================
const { sb, UUID_RE, ORDERS_TABLE } = require('./_portal');
const P = require('./_p2g');

const MAX_PER_CALL = 10;

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return res.status(405).json({ error: 'Method not allowed' }); }
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    const ids = Array.isArray(body && body.ids) ? body.ids.filter((i) => UUID_RE.test(String(i))) : [];
    const expected = Number(body && body.expectedTotalPence);
    const svc = P.svcOf(body && body.service);
    if (!ids.length || ids.length > MAX_PER_CALL) return res.status(400).json({ error: 'Choose between 1 and ' + MAX_PER_CALL + ' orders.' });
    if (!Number.isFinite(expected) || expected <= 0) return res.status(400).json({ error: 'Missing confirmed total.' });
    if (!P.configured() || !P.SENDER.Phone) return res.status(503).json({ error: 'Parcel2Go is not set up on this site yet.' });

    const results = [];
    try {
        const rows = await sb(`${ORDERS_TABLE}?id=in.(${ids.map(encodeURIComponent).join(',')})&select=*`);
        const byId = {};
        (rows || []).forEach((r) => { byId[r.id] = r; });

        // 1. Price everything first. Spend nothing until all checks pass.
        const plan = [];
        for (const id of ids) {
            const o = byId[id];
            if (!o) return res.status(400).json({ error: 'An order was not found. Nothing was bought.' });
            if (o.p2g_order_id) return res.status(400).json({ error: 'A label was already bought for ' + (o.customer_name || id) + '. Nothing was bought.' });
            const q = await P.quoteFor(o, svc);
            const order = await P.buildOrder(o, q);
            const check = await P.p2g('/orders/verify', { method: 'POST', body: order });
            if ((check && check.Errors || []).length) return res.status(400).json({ error: 'Parcel2Go would reject ' + (o.customer_name || id) + '. Nothing was bought.' });
            plan.push({ o, q, order });
        }
        const total = plan.reduce((s, p) => s + p.q.pricePence, 0);
        if (total !== expected) return res.status(409).json({ error: 'The price changed to £' + (total / 100).toFixed(2) + ' (you confirmed £' + (expected / 100).toFixed(2) + '). Nothing was bought. Check and try again.' });
        const bal = await P.balance();
        if (bal < total) return res.status(402).json({ error: 'Not enough PrePay balance (£' + (bal / 100).toFixed(2) + ' available, £' + (total / 100).toFixed(2) + ' needed). Nothing was bought.' });

        // 2. Buy one at a time. Stop on the first failure.
        for (const p of plan) {
            const name = p.o.customer_name || p.o.shipping_name || p.o.id;
            let step = 'creating the order', created = null;
            try {
                created = await P.p2g('/orders', { method: 'POST', body: p.order });
                const orderId = created.OrderId;
                const hash = created.Hash;
                if (!orderId || !hash) throw new Error('Parcel2Go did not return an order id.');
                if (Math.round(Number(created.TotalPrice) * 100) !== p.q.pricePence) throw new Error('Price changed at checkout. Nothing was charged for this one.');
                step = 'paying with PrePay';
                // Use the exact pay link Parcel2Go gave us for this order (hash included).
                let payPath = '/orders/' + encodeURIComponent(orderId) + '/paywithprepay?hash=' + encodeURIComponent(hash);
                const link = created.Links && (created.Links.PayWithPrePay || created.Links.paywithprepay);
                if (typeof link === 'string' && link.indexOf('/api/') > -1) payPath = link.slice(link.indexOf('/api/') + 4);
                await P.p2g(payPath, { method: 'POST' });
                // Paid. Save immediately so it can never be bought twice.
                await sb(`${ORDERS_TABLE}?id=eq.${encodeURIComponent(p.o.id)}`, {
                    method: 'PATCH',
                    headers: { Prefer: 'return=minimal' },
                    body: JSON.stringify({ p2g_order_id: String(orderId), p2g_hash: hash, label_service: p.q.serviceName, label_cost: p.q.pricePence, label_bought_at: new Date().toISOString() }),
                });
                let tracking = null;
                try {
                    const pn = await P.p2g('/orders/' + encodeURIComponent(orderId) + '/parcelnumbers', { method: 'POST' });
                    tracking = P.findTracking(pn)[0] || null;
                    if (tracking) await sb(`${ORDERS_TABLE}?id=eq.${encodeURIComponent(p.o.id)}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ tracking_number: tracking }) });
                } catch (_) { /* tracking can be fetched later */ }
                results.push({ id: p.o.id, name, ok: true, pricePence: p.q.pricePence, tracking });
            } catch (e) {
                console.error('[portal-label-buy]', step, e.status, 'links=' + JSON.stringify(Object.keys((typeof created !== 'undefined' && created && created.Links) || {})), e.message, JSON.stringify(e.data || '').slice(0, 500));
                results.push({ id: p.o.id, name, ok: false, error: 'Failed while ' + step + ': ' + e.message + (e.status ? ' (' + e.status + ')' : '') });
                break;
            }
        }
        const spent = results.filter((r) => r.ok).reduce((s, r) => s + r.pricePence, 0);
        return res.status(200).json({ results, spentPence: spent, balancePence: await P.balance().catch(() => null) });
    } catch (err) {
        console.error('[portal-label-buy]', err && err.message);
        return res.status(500).json({ error: (err && err.message) || 'Something went wrong.', results });
    }
};
