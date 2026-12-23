// Access-control tests. Models are stubbed: no database connection is made.
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-1234';
process.env.JWT_REFRESH_SECRET = '';
process.env.RATE_LIMIT_MAX = '10000';

const { test, before, after, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

mongoose.set('bufferCommands', false);
const app = require('../src/app');
const load = (name) => require(`../src/models/${name}`);
const User = load('User');
const Role = load('Role');
const UserPermission = load('UserPermission');
const { resolveGaushalaId } = require('../src/utils/roles');
const milkService = require('../src/services/milk.service');
const treatmentService = require('../src/services/treatment.service');

const id = () => new mongoose.Types.ObjectId().toString();
const OWN = id();
const OTHER = id();
const roles = Object.fromEntries(
  ['Superadmin', 'Admin', 'Clerk'].map((roleName) => [roleName, { _id: id(), roleName }]),
);
const person = (role, gaushalaId) => ({
  _id: id(),
  roleId: roles[role],
  gaushalaId,
  name: role,
  username: `${role}-${gaushalaId}`,
  emailId: `${role.toLowerCase()}@example.com`,
  isActive: true,
  saved: false,
  async save() { this.saved = true; },
  async comparePassword() { return true; },
});
const superadmin = person('Superadmin', OWN);
const admin = person('Admin', OWN);
const clerk = person('Clerk', OWN);
const peerAdmin = person('Admin', OWN);
const peerClerk = person('Clerk', OWN);
const otherAdmin = person('Admin', OTHER);
const users = [superadmin, admin, clerk, peerAdmin, peerClerk, otherAdmin];

// Chainable, awaitable stand-in for a mongoose query
const query = (value) => {
  const q = { then: (ok, fail) => Promise.resolve(value).then(ok, fail) };
  for (const m of ['populate', 'select', 'lean', 'sort']) q[m] = () => q;
  return q;
};

const token = (user, extra = {}) =>
  jwt.sign({ userId: user._id, ...extra }, process.env.JWT_SECRET, { expiresIn: '5m' });

let server;
let base;
const call = async (method, url, { user, body, bearer } = {}) => {
  const headers = {};
  const auth = bearer || (user && token(user));
  if (auth) headers.authorization = `Bearer ${auth}`;
  const isForm = body instanceof FormData;
  if (body && !isForm) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body && !isForm ? JSON.stringify(body) : body,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());

const stubUsers = () => {
  const find = (value) => query(users.find((u) => u._id === String(value)) || null);
  mock.method(User, 'findOne', (filter) => find(filter._id));
  mock.method(User, 'findById', find);
  mock.method(Role, 'findById', (value) =>
    query(Object.values(roles).find((r) => r._id === String(value?._id || value)) || null));
  mock.method(UserPermission, 'findOne', () => query({
    permissions: [['USER', 'USER_LIST'], ['ROLE', 'ROLE_LIST']].map(([moduleCode, subModuleCode]) => ({
      moduleCode, subModuleCode, canView: true, canAdd: true, canEdit: true, canDelete: true,
    })),
  }));
};
afterEach(() => {
  mock.restoreAll();
  users.forEach((u) => { u.saved = false; });
});

const recordRoutes = [
  ['CowMating', 'GET', '/matings/:id'],
  ...['update', 'pd-status', 'calving', 'abortion', 'delete'].map((a) => ['CowMating', 'POST', `/matings/:id/${a}`]),
  ['CowHeat', 'GET', '/heats/:id'],
  ...['update', 'delete'].map((a) => ['CowHeat', 'POST', `/heats/:id/${a}`]),
  ['CowTreatment', 'GET', '/treatments/:id'],
  ...['update', 'doses/1/administer', 'status', 'delete'].map((a) => ['CowTreatment', 'POST', `/treatments/:id/${a}`]),
  ['Worker', 'GET', '/workers/:id'],
  ...['update', 'status', 'leave', 'delete'].map((a) => ['Worker', 'POST', `/workers/:id/${a}`]),
  ['Department', 'GET', '/departments/:id'],
  ['Department', 'GET', '/departments/:id/workers'],
  ...['update', 'delete'].map((a) => ['Department', 'POST', `/departments/:id/${a}`]),
  ...[['FeedItem', 'FeedStockTransaction', '/feed-stock'], ['MedicalItem', 'MedicalStockTransaction', '/medical-stock']]
    .flatMap(([item, transaction, prefix]) => [
      [item, 'GET', `${prefix}/items/:id`],
      [item, 'POST', `${prefix}/items/:id/update`],
      [item, 'POST', `${prefix}/items/:id/delete`],
      [transaction, 'GET', `${prefix}/transactions/:id`],
    ]),
  ...['read', 'delete'].map((a) => ['Notification', 'POST', `/notifications/:id/${a}`]),
];

for (const [model, method, url] of recordRoutes) {
  test(`${method} ${url} rejects a record of another gaushala`, async () => {
    stubUsers();
    const lookup = mock.method(load(model), 'findById', () => query({ gaushalaId: OTHER }));
    const body = method === 'POST' ? {} : undefined;
    const res = await call(method, url.replace(':id', id()), { user: admin, body });
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal(lookup.mock.callCount(), 1);
  });
}

test('own-gaushala records and superadmin pass the record check', async () => {
  const requireRecordAccess = require('../src/middlewares/requireRecordAccess');
  const run = (user, gaushalaId) => new Promise((resolve) => {
    const Model = { findById: () => query({ gaushalaId }) };
    requireRecordAccess(Model)({ user, params: { id: id() } }, {}, resolve);
  });
  assert.equal(await run(admin, OWN), undefined);
  assert.equal(await run(superadmin, OTHER), undefined);
  assert.equal((await run(admin, OTHER)).statusCode, 403);
  assert.equal((await run(admin, null)).statusCode, 403);
});

test('a valid gaushalaId cannot hide a different one', () => {
  const req = (user, body, query_) => ({ user, body, query: query_ });
  assert.throws(() => resolveGaushalaId(req(admin, { gaushalaId: OWN }, { gaushalaId: OTHER })), { statusCode: 403 });
  assert.throws(() => resolveGaushalaId(req(admin, {}, { gaushalaId: OWN, gaushala_id: OTHER })), { statusCode: 403 });
  assert.equal(resolveGaushalaId(req(admin, { gaushalaId: OWN }, { gaushalaId: OWN })), OWN);
  assert.equal(resolveGaushalaId(req(superadmin, {}, { gaushalaId: OTHER })), OTHER);
});

test('notifications of another gaushala are rejected', async () => {
  stubUsers();
  const res = await call('GET', `/notifications?gaushalaId=${OTHER}`, { user: admin });
  assert.equal(res.status, 403);
});

test('milk and treatment entries only accept cows and workers of the same gaushala', async () => {
  const cow = mock.method(load('cow.model'), 'findOne', () => query({ _id: id() }));
  const worker = mock.method(load('Worker'), 'findOne', () => query(null));
  const milk = { gaushalaId: OWN, date: '2026-01-01', shift: 'morning', cowId: id(), workerId: id(), quantity: 1 };
  await assert.rejects(milkService.recordMilkProduction(milk, admin), /Worker not found/);
  assert.equal(cow.mock.calls[0].arguments[0].gaushala_id, OWN);
  assert.equal(worker.mock.calls[0].arguments[0].gaushalaId, OWN);

  mock.method(load('Gaushala'), 'findById', () => query({ _id: OWN }));
  cow.mock.mockImplementation(() => query(null));
  await assert.rejects(treatmentService.createTreatment({ gaushalaId: OWN, cowId: id() }, admin), /Cow not found/);
  assert.equal(cow.mock.calls[1].arguments[0].gaushala_id, OWN);
});

test('milk import picks the cow and worker of the target gaushala when names repeat', async () => {
  const XLSX = require('xlsx');
  const ownCow = { _id: id(), tag_id: 'T2', calf_name: 'Gauri', gaushala_id: OWN };
  const ownWorker = { _id: id(), name: 'Ramesh', gaushalaId: OWN };
  mock.method(load('Gaushala'), 'find', () => query([]));
  mock.method(load('cow.model'), 'find', () => query([{ ...ownCow, _id: id(), gaushala_id: OTHER }, ownCow]));
  mock.method(load('Worker'), 'find', () => query([{ ...ownWorker, _id: id(), gaushalaId: OTHER }, ownWorker]));
  const record = mock.method(milkService, 'recordMilkProduction', async () => ({ _id: id() }));
  const sheets = [
    [['tag_id', 'worker', '2026-01-01', ''], ['', '', 'Morning', 'Evening'], ['Gauri', 'Ramesh', 5, '']],
    // The SAMPLE row (skipped by the importer) keeps this from being detected as the matrix layout
    [['cow_name', 'date', 'shift', 'worker', 'quantity'], ['SAMPLE', '', '', '', ''], ['Gauri', '2026-01-01', 'morning', 'Ramesh', 5]],
  ];
  for (const rows of sheets) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    const fileBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const result = await milkService.importMilkProductionFromExcel({ fileBuffer, defaultGaushalaId: OWN, user: admin });
    assert.equal(result.importedCount, 1, JSON.stringify(result.errors));
    const saved = record.mock.calls.at(-1).arguments[0];
    assert.equal(String(saved.cowId), ownCow._id);
    assert.equal(String(saved.workerId), ownWorker._id);
  }
});

test('an admin can only change passwords inside their gaushala', async () => {
  stubUsers();
  const body = (user) => ({ userId: user._id, newPassword: 'new-password-1' });
  assert.equal((await call('POST', '/auth/change-password', { user: admin, body: body(otherAdmin) })).status, 403);
  assert.equal(otherAdmin.saved, false);
  assert.equal((await call('POST', '/auth/change-password', { user: admin, body: body(peerClerk) })).status, 200);
  assert.equal((await call('POST', '/auth/change-password', { user: superadmin, body: body(otherAdmin) })).status, 200);
});

test('an admin can only manage permissions inside their gaushala', async () => {
  stubUsers();
  const update = mock.method(UserPermission, 'findOneAndUpdate', () => query({}));
  const save = (user, target) =>
    call('POST', `/permissions/users/${target._id}`, { user, body: { permissions: [] } });
  assert.equal((await save(admin, otherAdmin)).status, 403);
  assert.equal((await save(admin, superadmin)).status, 403);
  assert.equal((await call('GET', `/permissions/users/${otherAdmin._id}`, { user: admin })).status, 403);
  assert.equal(update.mock.callCount(), 0);
  assert.equal((await save(admin, peerClerk)).status, 200);
});

test('a non-admin with user-edit permission cannot escalate', async () => {
  stubUsers();
  const update = (user, target, body) => call('POST', `/users/${target._id}/update`, { user, body });
  assert.equal((await update(clerk, clerk, { roleId: roles.Admin._id })).status, 403);
  assert.equal((await update(clerk, peerAdmin, { name: 'x' })).status, 403);
  assert.equal((await update(clerk, peerClerk, { password: 'new-password-1' })).status, 403);
  assert.equal((await call('POST', `/users/${peerAdmin._id}/status`, { user: clerk, body: {} })).status, 403);
  assert.equal((await call('POST', `/users/${peerAdmin._id}/delete`, { user: clerk, body: {} })).status, 403);
  assert.ok(users.every((u) => !u.saved));
  assert.equal((await update(clerk, peerClerk, { name: 'x' })).status, 200);
  assert.equal((await update(admin, peerAdmin, { name: 'x' })).status, 200);
});

test('a non-admin cannot create Admin users or manage the Admin role', async () => {
  stubUsers();
  mock.method(load('Gaushala'), 'findById', () => query({ _id: OWN }));
  const create = mock.method(User, 'create', async () => clerk);
  const newUser = { name: 'x', roleId: roles.Admin._id, emailId: 'x@example.com', username: 'x', password: 'password-1' };
  assert.equal((await call('POST', '/users', { user: clerk, body: newUser })).status, 403);
  assert.equal(create.mock.callCount(), 0);
  assert.equal((await call('POST', '/roles', { user: clerk, body: { roleName: 'ADMIN' } })).status, 403);
  assert.equal((await call('POST', `/roles/${roles.Clerk._id}/update`, { user: clerk, body: { roleName: 'Admin' } })).status, 403);
  assert.equal((await call('POST', `/roles/${roles.Admin._id}/delete`, { user: clerk, body: {} })).status, 403);
});

test('previously open endpoints need a login', async () => {
  const open = [
    ['GET', `/dashboard/alerts-summary?gaushalaId=${OWN}`],
    ['GET', '/cows/import-template'],
    ['GET', '/milk/import-template'],
    ['POST', '/uploads'],
    ['POST', '/uploads/file'],
  ];
  for (const [method, url] of open) assert.equal((await call(method, url)).status, 401, url);
});

test('uploads only accept matching image and PDF extensions', async () => {
  stubUsers();
  const upload = (name, type) => {
    const body = new FormData();
    body.append('file', new Blob(['x'], { type }), name);
    return call('POST', '/uploads', { user: admin, body });
  };
  for (const [name, type] of [['a.html', 'image/png'], ['a.aspx', 'image/png'], ['a.svg', 'image/svg+xml'], ['a', 'image/png']]) {
    assert.equal((await upload(name, type)).status, 400, name);
  }
  const ok = await upload('a.PNG', 'image/png');
  assert.equal(ok.status, 201);
  fs.unlinkSync(path.join(process.cwd(), 'uploads', ok.body.data.filename));
});

test('access and refresh tokens are not interchangeable', async () => {
  stubUsers();
  const refresh = token(admin, { type: 'refresh' });
  const access = token(admin);
  assert.equal((await call('GET', `/users/${peerClerk._id}`, { bearer: refresh })).status, 401);
  assert.equal((await call('GET', `/permissions/users/${peerClerk._id}`, { bearer: refresh })).status, 401);
  assert.equal((await call('GET', `/users/${peerClerk._id}`, { bearer: access })).status, 200);
  assert.equal((await call('POST', '/auth/refresh-token', { body: { refreshToken: access } })).status, 401);
  assert.equal((await call('POST', '/auth/refresh-token', { body: { refreshToken: refresh } })).status, 200);
});
