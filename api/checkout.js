// /api/checkout.js
// Vercel serverless function — creates a Stripe Checkout Session.
//
// CRITICAL: This file is the security boundary. The browser sends
// { id, qty } pairs only. Prices, names, and images are looked up
// server-side from PRODUCTS below. Never trust client-sent prices.
//
// Required env var on Vercel: STRIPE_SECRET_KEY  (sk_test_... or sk_live_...)

const Stripe = require('stripe');

// ============================================================
// Single source of truth for products. Update prices here.
// Prices are in pence (Stripe uses smallest currency unit).
// ============================================================
const PRODUCTS = {
    'stag-opener': {
        name: 'The Stag Opener',
        price: 1500, // £15.00
        image: 'opener-main.jpg',
        description: 'Red deer antler and polished steel',
    },
    'dog-chew': {
        name: 'Antler Dog Chew',
        price: 1000, // £10.00
        image: 'chew-main.jpg',
        description: 'Natural red deer antler, nothing added',
    },
    'the-bundle': {
        name: 'The Bundle',
        price: 2000, // £20.00
        image: 'opener-box.jpg',
        description: 'The Stag Opener and an Antler Dog Chew',
    },
};

// UK shipping: £4.50 per box, capped quietly at £20 per order.
// A box holds max 6 items: 6 openers/chews or 3 bundles (opener=2, chew=2, bundle=4 of 12 slots).
// "Separate boxes" = one box per unit. "One box" = the fewest boxes that fit everything.
const SLOTS = { 'stag-opener': 2, 'dog-chew': 2, 'the-bundle': 4 };
const BOX_SLOTS = 12;
const SHIPPING_PER_BOX_PENCE = 450; // £4.50
const SHIPPING_CAP_PENCE = 2000; // £20.00 (not advertised)

// Codes that remove shipping entirely (checked server-side, case-insensitive).
const FREE_SHIPPING_CODES = ['INPERSON'];
// Percentage codes entered in the website cart. Each maps to a Stripe promo code.
// When a cart code is used, Stripe's own promo box is hidden; with no cart code, it shows.
const PERCENT_CODES = ['FESTIVESTAG'];

// ============================================================
// Handler
// ============================================================
module.exports = async (req, res) => {
    // Defensive method check
    if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return res.status(405).json({ error: 'Method not allowed' });
    }

    if (!process.env.STRIPE_SECRET_KEY) {
        console.error('STRIPE_SECRET_KEY env var not set');
        return res.status(500).json({ error: 'Server is not configured' });
    }

    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
        apiVersion: '2024-06-20',
    });

    try {
        // Parse + validate the request body
        const body = req.body && typeof req.body === 'object'
            ? req.body
            : JSON.parse(req.body || '{}');

        const items = Array.isArray(body.items) ? body.items : [];
        if (items.length === 0) {
            return res.status(400).json({ error: 'Cart is empty' });
        }

        // Build Stripe line_items by looking up each id in our PRODUCTS map.
        // Reject anything we don't recognise.
        const origin = getOrigin(req);
        const lineItems = [];
        let units = 0;
        let slots = 0;
        const skuMap = {}; // { 'tine-opener': 2, ... } — recorded in metadata for the webhook

        for (const item of items) {
            const id = String(item.id || '').trim();
            const qty = Math.max(1, Math.min(10, parseInt(item.qty, 10) || 1));

            const product = PRODUCTS[id];
            if (!product) {
                return res.status(400).json({ error: `Unknown product: ${id}` });
            }

            skuMap[id] = (skuMap[id] || 0) + qty;
            units += qty;
            slots += SLOTS[id] * qty;

            lineItems.push({
                quantity: qty,
                price_data: {
                    currency: 'gbp',
                    unit_amount: product.price, // SERVER-SIDE PRICE — never trusts client
                    product_data: {
                        name: product.name,
                        description: product.description,
                        images: [`${origin}/assets/${product.image}`],
                    },
                },
            });
        }

        // Packing choice: required whenever there is more than one item.
        let packaging = 'single';
        if (units > 1) {
            if (!['one-box', 'separate'].includes(body.packaging)) {
                return res.status(400).json({ error: 'Please choose how you would like it packed.' });
            }
            packaging = body.packaging;
        }
        const minBoxes = Math.max(1, Math.ceil(slots / BOX_SLOTS));
        // Never fewer than the minimum that physically fits; separate = one per unit.
        const boxes = packaging === 'separate' ? units : minBoxes;
        const note = String(body.note || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);

        const code = String(body.code || '').trim().toUpperCase();
        const freeShipping = FREE_SHIPPING_CODES.includes(code);
        let promoId = null;
        if (PERCENT_CODES.includes(code)) {
            const found = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
            if (!found.data.length) {
                return res.status(400).json({ error: 'That code has expired. Please remove it and try again.' });
            }
            promoId = found.data[0].id;
        }
        const cartCode = freeShipping || !!promoId;
        const shippingPence = freeShipping
            ? 0
            : Math.min(SHIPPING_CAP_PENCE, SHIPPING_PER_BOX_PENCE * boxes);

        // Create the Checkout Session
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            line_items: lineItems,
            currency: 'gbp',

            // UK only — collect shipping address
            shipping_address_collection: { allowed_countries: ['GB'] },

            // UK shipping, per box with a cap
            shipping_options: [
                {
                    shipping_rate_data: {
                        type: 'fixed_amount',
                        fixed_amount: { amount: shippingPence, currency: 'gbp' },
                        display_name: freeShipping ? 'Free delivery (in person code)' : `UK delivery (${boxes} ${boxes === 1 ? 'box' : 'boxes'})`,
                        delivery_estimate: {
                            minimum: { unit: 'business_day', value: 5 },
                            maximum: { unit: 'business_day', value: 10 },
                        },
                    },
                },
            ],

            // Where to bounce the customer afterwards
            success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${origin}/shop.html`,

            // Light touch metadata for your own records + the webhook.
            // `skus` lets the order-storage webhook record exactly what sold,
            // without having to reverse-engineer product names from line items.
            metadata: {
                source: 'stagandsteel.co.uk',
                skus: JSON.stringify(skuMap), // e.g. {"tine-opener":2,"corkscrew":1}
                packaging,
                boxes: String(boxes),
                ...(note ? { note } : {}),
                ...(freeShipping ? { shipping_code: code } : {}),
                ...(promoId ? { discount_code: code } : {}),
            },

            // Collect customer email
            phone_number_collection: { enabled: true },

            // Cart code used: apply it and hide Stripe's promo box. No cart code: show the box.
            ...(promoId
                ? { discounts: [{ promotion_code: promoId }] }
                : { allow_promotion_codes: !cartCode }),
        });

        return res.status(200).json({ url: session.url });
    } catch (err) {
        console.error('Stripe checkout error:', err);
        return res.status(500).json({
            error: err && err.message ? err.message : 'Checkout failed',
        });
    }
};

// ============================================================
// Helpers
// ============================================================
function getOrigin(req) {
    // Prefer the request's actual host so this works on previews,
    // production, and custom domains without code changes.
    const proto = req.headers['x-forwarded-proto'] || 'https';
    const host = req.headers['x-forwarded-host']
        || req.headers.host
        || 'stagandsteel.vercel.app';
    return `${proto}://${host}`;
}
