// =============================================================
//  GET /api/portal-address-search?q=...            -> suggestions
//  GET /api/portal-address-search?id=...           -> full address (getAddress only)
//  Behind the portal password (middleware matches /api/portal-*).
//  Uses getAddress.io when GETADDRESS_API_KEY is set (full UK PAF data),
//  otherwise falls back to OpenStreetMap Photon (free, no key, less complete).
//  Designed by Barker Digital
// =============================================================
const GA = 'https://api.getAddress.io';

function send(res, code, body) { res.status(code).json(body); }

module.exports = async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const q = String((req.query && req.query.q) || '').trim().slice(0, 100);
    const id = String((req.query && req.query.id) || '').trim().slice(0, 120);
    const key = process.env.GETADDRESS_API_KEY;
    try {
        if (key && id) {
            const r = await fetch(`${GA}/get/${encodeURIComponent(id)}?api-key=${encodeURIComponent(key)}`);
            if (!r.ok) return send(res, 502, { error: 'Address lookup failed.' });
            const a = await r.json();
            return send(res, 200, { address: {
                line1: a.line_1 || '', line2: [a.line_2, a.line_3].filter(Boolean).join(', '),
                city: a.town_or_city || '', postcode: a.postcode || '',
            } });
        }
        if (q.length < 3) return send(res, 200, { suggestions: [] });
        if (key) {
            const r = await fetch(`${GA}/autocomplete/${encodeURIComponent(q)}?api-key=${encodeURIComponent(key)}&all=true`);
            if (!r.ok) return send(res, 502, { error: 'Address lookup failed.' });
            const j = await r.json();
            return send(res, 200, { suggestions: (j.suggestions || []).slice(0, 8).map(s => ({ label: s.address, id: s.id })) });
        }
        // Free fallback: Photon, restricted to roughly the UK.
        const url = 'https://photon.komoot.io/api/?lang=en&limit=10&bbox=-8.7,49.8,1.8,60.9&q=' + encodeURIComponent(q);
        const r = await fetch(url);
        if (!r.ok) return send(res, 502, { error: 'Address lookup failed.' });
        const j = await r.json();
        const out = [];
        for (const f of (j.features || [])) {
            const p = f.properties || {};
            if (p.countrycode && p.countrycode !== 'GB') continue;
            const street = p.street || p.name || '';
            const line1 = [p.housenumber, street].filter(Boolean).join(' ') || p.name || '';
            const city = p.city || p.town || p.village || p.locality || p.district || '';
            if (!line1) continue;
            const a = { line1, line2: '', city, postcode: (p.postcode || '').toUpperCase() };
            out.push({ label: [a.line1, a.city, a.postcode].filter(Boolean).join(', '), address: a });
        }
        return send(res, 200, { suggestions: out.slice(0, 8) });
    } catch (e) {
        return send(res, 502, { error: 'Address lookup is not available right now.' });
    }
};
