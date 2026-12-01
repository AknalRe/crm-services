import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import legalRouter, { legalOperator, renderLegalPage } from './legal';

test('legal pages are served as readable HTML without a session', async () => {
  const app = Fastify();
  await app.register(legalRouter, { prefix: '/api/public/legal' });
  for (const [page, heading] of [
    ['privacy', 'Kebijakan Privasi'],
    ['terms', 'Ketentuan Layanan'],
    ['data-deletion', 'Penghapusan Data'],
  ] as const) {
    const res = await app.inject({ method: 'GET', url: `/api/public/legal/${page}` });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.ok(res.body.includes(`<h2>${heading}</h2>`), page);
    assert.ok(res.body.includes('lang="en"'), 'has an English version for reviewers');
    assert.ok(!res.body.includes('<script'), 'readable without scripts');
  }
  await app.close();
});

test('the operator comes from the environment and is escaped', () => {
  assert.deepEqual(legalOperator({}), { name: 'Reneo CRM', email: 'aldisao11@gmail.com' });
  const op = legalOperator({ LEGAL_ENTITY_NAME: 'PT <Contoh>', LEGAL_CONTACT_EMAIL: 'data@contoh.id' });
  const html = renderLegalPage('privacy', op);
  assert.ok(html.includes('PT &lt;Contoh&gt;'));
  assert.ok(!html.includes('<Contoh>'));
  assert.ok(html.includes('data@contoh.id'));
});
