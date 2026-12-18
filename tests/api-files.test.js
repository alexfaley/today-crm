// Файлы сделок и компаний: загрузка, скачивание, общий список, видимость сотруднику, корзина компании.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startApi, uniq, uniqueToken } from './api-harness.mjs';

const api = await startApi('files');
const { admin } = api;

async function dealAndCompany() {
  const tag = uniqueToken();
  const company = await admin.post('/companies', { name: `${tag} Ltd` }, 201);
  const deal = await admin.post(
    '/deals',
    { name: `${tag} Pilot`, stage_id: api.stages[0].id, company_id: company.id, owner_id: api.owner.id },
    201,
  );
  return { tag, company, deal };
}

test('файл сделки загружается и скачивается, файл компании пишется в её историю', async () => {
  const { tag, company, deal } = await dealAndCompany();
  const brief = `${tag}brief.txt`;
  const uploaded = await api.uploadFile(admin, 'deal', deal.id, brief, 'text/plain', 'Project brief');
  assert.equal(uploaded.status, 201);
  const attachment = await uploaded.json();
  const downloaded = await admin.raw(`/attachments/${attachment.id}/download`);
  assert.equal(downloaded.status, 200);
  assert.equal(await downloaded.text(), 'Project brief', 'содержимое файла');

  const profile = await api.uploadFile(
    admin,
    'company',
    company.id,
    `${tag}profile.pdf`,
    'application/pdf',
    'Synthetic profile',
  );
  assert.equal(profile.status, 201);
  const companyFile = await profile.json();
  const history = (await admin.get(`/companies/${company.id}`)).activity;
  assert.ok(history.some(row => row.event.includes('Прикреплён файл')));

  assert.deepEqual(
    (await admin.get(`/files?kind=deal&q=${tag}brief`)).items.map(row => row.id),
    [attachment.id],
  );
  assert.deepEqual(
    (await admin.get(`/files?kind=company&q=${tag}profile`)).items.map(row => row.id),
    [companyFile.id],
  );
  const targets = await admin.get(`/file-targets?kind=company&q=${tag}`);
  assert.equal(targets.find(row => row.id === company.id).name, `${tag} Ltd`);
  assert.equal((await admin.get(`/files?q=${tag}&page_size=25`)).total, 2);
});

test('сотрудник «только свои» не видит файлы чужой сделки, но видит файл своей компании', async () => {
  const { tag, company, deal } = await dealAndCompany();
  const own = await api.addMember('Читатель файлов', {
    role: 'member',
    deal_access: 'own',
    task_access: 'own',
    contact_access: 'own',
    company_access: 'own',
  });
  const dealFile = await (
    await api.uploadFile(admin, 'deal', deal.id, `${tag}deal.txt`, 'text/plain', 'Project brief')
  ).json();
  const companyFile = await (
    await api.uploadFile(admin, 'company', company.id, `${tag}co.pdf`, 'application/pdf', 'Synthetic profile')
  ).json();
  await admin.patch(`/companies/${company.id}`, { owner_id: own.user.id });

  assert.deepEqual(
    (await own.client.get(`/files?q=${tag}`)).items.map(row => row.id),
    [companyFile.id],
  );
  assert.equal((await own.client.raw(`/attachments/${dealFile.id}/download`)).status, 404);
  assert.deepEqual(
    (await own.client.get(`/file-targets?kind=deal&q=${tag}`)).map(row => row.id),
    [],
  );
});

test('удаление компании прячет её файлы, восстановление возвращает', async () => {
  const { tag, company } = await dealAndCompany();
  const file = await (
    await api.uploadFile(admin, 'company', company.id, `${tag}trash.pdf`, 'application/pdf', uniq('data'))
  ).json();
  const list = async () => (await admin.get(`/files?kind=company&q=${tag}trash`)).total;
  const download = async () => (await admin.raw(`/attachments/${file.id}/download`)).status;
  assert.deepEqual([await list(), await download()], [1, 200]);
  await admin.del(`/companies/${company.id}`);
  assert.deepEqual([await list(), await download()], [0, 404]);
  await admin.post(`/companies/${company.id}/restore`);
  assert.deepEqual([await list(), await download()], [1, 200]);
});
