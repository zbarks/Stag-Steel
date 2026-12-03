// =============================================================
//  GET /api/portal-label?ids=a,b   -> one PDF of 4x6 labels
//  Designed by Barker Digital
// =============================================================
const { PDFDocument } = require('pdf-lib');
const { sb, UUID_RE, ORDERS_TABLE } = require('./_portal');
const P = require('./_p2g');

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const ids = String((req.query && req.query.ids) || '').split(',').filter((i) => UUID_RE.test(i)).slice(0, 30);
    if (!ids.length) return res.status(400).json({ error: 'No orders chosen.' });
    try {
        const rows = await sb(`${ORDERS_TABLE}?id=in.(${ids.join(',')})&select=id,p2g_order_id,p2g_hash`);
        const byId = {};
        (rows || []).forEach((r) => { byId[r.id] = r; });
        const crows = await sb(`stag_steel_custom_labels?id=in.(${ids.join(',')})&select=id,p2g_order_id,p2g_hash`);
        (crows || []).forEach((r) => { byId[r.id] = r; });
        const out = await PDFDocument.create();
        let n = 0;
        for (const id of ids) {
            const r = byId[id];
            if (!r || !r.p2g_order_id) continue;
            const labels = await P.labelPdfs(r.p2g_order_id, r.p2g_hash);
            for (const b64 of labels) {
                const src = await PDFDocument.load(Buffer.from(b64, 'base64'));
                const pages = await out.copyPages(src, src.getPageIndices());
                pages.forEach((pg) => out.addPage(pg));
                n++;
            }
        }
        if (!n) return res.status(404).json({ error: 'No labels found for those orders.' });
        const bytes = await out.save();
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="labels.pdf"');
        return res.status(200).send(Buffer.from(bytes));
    } catch (err) {
        console.error('[portal-label]', err && err.message);
        return res.status(500).json({ error: 'Could not get labels. ' + (err && err.message || '') });
    }
};
