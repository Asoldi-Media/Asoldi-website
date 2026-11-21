// Synthetic shop for the export package tests: invented business, example.com addresses, reserved
// numbers. Includes a second client's records (planted) and a CMS server file (planted).
export const FIXTURE_CLIENT = 'export-client-a';
export const OTHER_CLIENT = 'export-client-b';

export function syntheticShop() {
  return {
    clientId: FIXTURE_CLIENT,
    site: [
      { path: 'index.html', content: '<!doctype html><title>Testbutikken</title>' },
      { path: 'assets/style.css', content: 'body{margin:0}' },
      { path: 'produkter/index.html', content: '<h1>Produkter</h1>' },
    ],
    plantedServerFile: { path: 'server/capabilities.js', content: 'module.exports = {};' },
    media: [
      { path: 'logo.png', content: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) },
      { path: 'hero.jpg', content: Buffer.from([255, 216, 255, 224]) },
    ],
    cms: {
      products: [
        { id: 'p1', name: 'Kopp', sku: 'KOPP-1', price: 149, currency: 'NOK', status: 'active', description: 'Keramikk, "stor"' },
        { id: 'p2', name: 'Tallerken', sku: 'TAL-1', price: 99, currency: 'NOK', status: 'active', description: '' },
      ],
      orders: [{ id: 'o1', createdAt: '2026-10-01T10:00:00Z', status: 'paid', customerId: 'c1', email: 'kari@example.com', total: 248, currency: 'NOK', items: [{ sku: 'KOPP-1', qty: 1 }, { sku: 'TAL-1', qty: 1 }] }],
      customers: [
        { id: 'c1', name: 'Kari Testesen', email: 'kari@example.com', phone: '+4790000001', createdAt: '2026-09-30T09:00:00Z', consentStatus: 'granted', consentSource: 'checkout-form', consentTextShown: 'Jeg vil motta nyhetsbrev', consentTime: '2026-09-30T09:01:00Z', doubleOptInState: 'confirmed' },
        { id: 'c2', name: 'Ola Testesen', email: 'ola@example.com', phone: '', createdAt: '2026-10-02T09:00:00Z', consentStatus: 'none', consentSource: '', consentTextShown: '', consentTime: '', doubleOptInState: '' },
        { id: 'cx', clientId: OTHER_CLIENT, name: 'Planted Other', email: 'other@example.com' },
      ],
      posts: [{ id: 'b1', title: 'Hei', slug: 'hei', status: 'published', publishedAt: '2026-10-05T08:00:00Z', body: 'Velkommen' }],
      forms: [{ id: 'f1', form: 'contact', submittedAt: '2026-10-06T12:00:00Z', name: 'Kari', email: 'kari@example.com', message: 'Hallo, spørsmål' }],
      consent: [{ id: 'k1', subject: 'kari@example.com', purpose: 'newsletter', status: 'granted', source: 'checkout-form', textShown: 'Jeg vil motta nyhetsbrev', time: '2026-09-30T09:01:00Z', doubleOptInState: 'confirmed' }],
    },
  };
}
