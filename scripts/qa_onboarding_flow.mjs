/**
 * qa_onboarding_flow.mjs
 * ======================
 * End-to-end isolated QA checklist validating:
 *   1. Lead submission with `sms_consent` & `terms_consent`
 *   2. Multi-tenant workspace isolation in Firestore (`infinite-leads-db` schema)
 *   3. Simulated call disposition (`Callback`) -> lead status/stage update + follow-up task
 *   4. Simulated inbound `STOP` SMS webhook -> permanent suppression + pre-send SMS & pre-dial Voice blocks
 *
 * SAFETY GUARANTEES:
 *   - Uses an isolated in-memory Firestore store (never touches live `infinite-leads-db`).
 *   - Uses a mocked Twilio client & RFC-reserved 555 test numbers (never sends real SMS or calls).
 *
 * Run:
 *   npm run qa
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../server.js';

// --- Isolated In-Memory Firestore Mock (strictly zero production I/O) ---
class InMemoryFirestore {
  constructor() {
    this.store = new Map(); // path -> data
    this._seq = 1;
  }

  _nextId(prefix = 'doc') {
    return `${prefix}_${this._seq++}`;
  }

  _makeDocRef(path) {
    const self = this;
    const segments = path.split('/');
    const id = segments[segments.length - 1];
    const parentColPath = segments.slice(0, -1).join('/');
    const grandParentDocPath = segments.length >= 3 ? segments.slice(0, -2).join('/') : null;

    return {
      id,
      path,
      parent: {
        id: segments[segments.length - 2],
        parent: grandParentDocPath ? { id: segments[segments.length - 3], path: grandParentDocPath } : null,
      },
      collection(subCol) {
        return self._makeColRef(`${path}/${subCol}`);
      },
      async get() {
        const exists = self.store.has(path);
        const data = exists ? structuredClone(self.store.get(path)) : undefined;
        return { id, exists, ref: this, data: () => data };
      },
      async set(data, opts = {}) {
        const prev = opts.merge && self.store.has(path) ? self.store.get(path) : {};
        self.store.set(path, { ...prev, ...data });
      },
      async update(patch) {
        if (!self.store.has(path)) throw new Error(`Doc not found: ${path}`);
        const prev = self.store.get(path);
        self.store.set(path, { ...prev, ...patch });
      },
    };
  }

  _makeColRef(colPath) {
    const self = this;
    const makeQuery = (filters = []) => ({
      where(field, op, value) {
        return makeQuery([...filters, { field, op, value }]);
      },
      async get() {
        const docs = [];
        for (const [docPath, data] of self.store.entries()) {
          const parts = docPath.split('/');
          const parentPath = parts.slice(0, -1).join('/');
          if (parentPath !== colPath) continue;
          const matches = filters.every((f) => f.op === '==' && data[f.field] === f.value);
          if (matches) {
            const ref = self._makeDocRef(docPath);
            docs.push({ id: ref.id, exists: true, ref, data: () => structuredClone(data) });
          }
        }
        return { size: docs.length, docs, forEach: (fn) => docs.forEach(fn) };
      },
    });

    return {
      doc(id) {
        return self._makeDocRef(`${colPath}/${id || self._nextId(colPath.replace(/\//g, '_'))}`);
      },
      async add(data) {
        const ref = this.doc();
        await ref.set(data);
        return ref;
      },
      where(field, op, value) {
        return makeQuery([{ field, op, value }]);
      },
      async get() {
        return makeQuery([]).get();
      },
    };
  }

  collection(name) {
    return this._makeColRef(name);
  }

  collectionGroup(groupName) {
    const self = this;
    return {
      async get() {
        const docs = [];
        for (const [docPath, data] of self.store.entries()) {
          const parts = docPath.split('/');
          if (parts.length >= 2 && parts[parts.length - 2] === groupName) {
            const ref = self._makeDocRef(docPath);
            docs.push({ id: ref.id, exists: true, ref, data: () => structuredClone(data) });
          }
        }
        return { size: docs.length, docs, forEach: (fn) => docs.forEach(fn) };
      },
    };
  }

  batch() {
    const ops = [];
    return {
      set(ref, data, opts) {
        ops.push(() => ref.set(data, opts));
      },
      update(ref, patch) {
        ops.push(() => ref.update(patch));
      },
      async commit() {
        for (const op of ops) await op();
      },
    };
  }
}

function computeTwilioSignature(authToken, url, params) {
  const keys = Object.keys(params).sort();
  let payload = url;
  for (const k of keys) payload += k + params[k];
  return crypto.createHmac('sha1', authToken).update(Buffer.from(payload, 'utf-8')).digest('base64');
}

async function runQA() {
  const TEST_AUTH_TOKEN = 'qa_mock_twilio_auth_token_never_live';
  const WS_A = 'ws_qa_client_a';
  const WS_B = 'ws_qa_client_b';
  const CALLER_UID = 'uid_qa_caller_1';
  const WORKSPACE_NUMBER = '+15550001111';
  const TEST_LEAD_PHONE = '+15550002222';
  const WEBHOOK_API_KEY = 'qa_webhook_secret_key_1234567890';

  const fakeDb = new InMemoryFirestore();
  const fakeAuth = {
    async verifyIdToken(token) {
      if (token === 'valid_caller_token') {
        return { uid: CALLER_UID, email: 'caller@client-a.test', workspaceId: WS_A, role: 'caller' };
      }
      throw new Error('Invalid token');
    },
  };

  let twilioSmsCalls = 0;
  const fakeTwilioClient = {
    messages: {
      async create(opts) {
        twilioSmsCalls += 1;
        return { sid: `SM_MOCK_${twilioSmsCalls}`, ...opts };
      },
    },
  };

  // Seed isolated workspaces, pipelines, caller user, telephony & webhook settings
  await fakeDb.collection('workspaces').doc(WS_A).set({
    name: 'QA Client A (Real Estate)',
    templateType: 'real_estate',
    defaultPipelineId: 'pipe_a',
  });
  await fakeDb.collection('pipelines').doc('pipe_a').set({
    workspaceId: WS_A,
    name: 'Real Estate Acquisitions',
    stages: [
      { id: 'new_lead', label: 'New Lead', order: 0 },
      { id: 'contacted', label: 'Contacted', order: 1 },
      { id: 'motivated', label: 'Motivated', order: 2 },
      { id: 'closed', label: 'Closed', order: 5 },
    ],
  });
  await fakeDb.collection('workspaces').doc(WS_A).collection('settings').doc('telephony').set({
    defaultCallerId: WORKSPACE_NUMBER,
    localPresenceEnabled: false,
    localPresenceNumbers: {},
  });
  await fakeDb.collection('workspaces').doc(WS_A).collection('settings').doc('webhooks').set({
    apiKey: WEBHOOK_API_KEY,
  });
  await fakeDb.collection('users').doc(CALLER_UID).set({
    workspaceId: WS_A,
    role: 'caller',
    email: 'caller@client-a.test',
  });

  // Start Express app on ephemeral localhost port
  let server;
  let baseUrl;
  const appHolder = { app: null };
  await new Promise((resolve) => {
    const tempApp = createApp({
      db: fakeDb,
      adminAuth: fakeAuth,
      twilioClient: fakeTwilioClient,
      env: {
        TWILIO_AUTH_TOKEN: TEST_AUTH_TOKEN,
        PUBLIC_BASE_URL: 'http://127.0.0.1',
      },
    });
    appHolder.app = tempApp;
    server = tempApp.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  // Rebuild app bound with exact PUBLIC_BASE_URL for Twilio signature verification
  await new Promise((resolve) => server.close(resolve));
  const app = createApp({
    db: fakeDb,
    adminAuth: fakeAuth,
    twilioClient: fakeTwilioClient,
    env: {
      TWILIO_AUTH_TOKEN: TEST_AUTH_TOKEN,
      PUBLIC_BASE_URL: baseUrl,
    },
  });
  await new Promise((resolve) => {
    const port = Number(new URL(baseUrl).port);
    server = app.listen(port, '127.0.0.1', resolve);
  });

  try {
    console.log('\n=== QA Onboarding & Compliance Checklist (Isolated / No Live SMS or Calls) ===\n');

    // ------------------------------------------------------------------
    // CHECK 1: Submit test lead with sms_consent & terms_consent
    // ------------------------------------------------------------------
    const leadRes = await fetch(`${baseUrl}/api/leads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-workspace-api-key': WEBHOOK_API_KEY,
      },
      body: JSON.stringify({
        workspaceId: WS_A,
        name: 'QA Test Prospect',
        phone: TEST_LEAD_PHONE,
        property: '100 Test Way, Toledo, OH 43604',
        market: 'Toledo, OH',
        source: 'QA Web Form',
        sms_consent: true,
        terms_consent: true,
      }),
    });
    const leadJson = await leadRes.json();
    assert.equal(leadRes.status, 200, `Expected 200 from /api/leads, got ${leadRes.status}: ${JSON.stringify(leadJson)}`);
    assert.ok(leadJson.id, 'Expected created lead ID');
    const leadId = leadJson.id;
    console.log(`[PASS] 1. Submitted test lead (${leadId}) with sms_consent=true & terms_consent=true`);

    // ------------------------------------------------------------------
    // CHECK 2: Confirm lead lands in right client workspace in Firestore
    // ------------------------------------------------------------------
    const storedLeadSnap = await fakeDb.collection('leads').doc(leadId).get();
    assert.equal(storedLeadSnap.exists, true);
    const storedLead = storedLeadSnap.data();
    assert.equal(storedLead.workspaceId, WS_A);
    assert.equal(storedLead.pipelineId, 'pipe_a');
    assert.equal(storedLead.stageId, 'new_lead');
    assert.equal(storedLead.customFields.sms_consent, true);
    assert.equal(storedLead.customFields.terms_consent, true);
    assert.equal(storedLead.dialerEligible, true);

    const wsBLeads = await fakeDb.collection('leads').where('workspaceId', '==', WS_B).get();
    assert.equal(wsBLeads.size, 0, 'Lead leaked into another client workspace');
    console.log(`[PASS] 2. Confirmed lead isolated to workspace "${WS_A}" (0 leads in "${WS_B}")`);

    // ------------------------------------------------------------------
    // CHECK 3: Simulated call disposition updates lead status & follow-up task
    // ------------------------------------------------------------------
    const callbackAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const dispRes = await fetch(`${baseUrl}/api/dispositions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer valid_caller_token',
      },
      body: JSON.stringify({
        leadId,
        disposition: 'Callback',
        notes: 'Prospect asked to call back at 4pm',
        callbackAt,
      }),
    });
    const dispJson = await dispRes.json();
    assert.equal(dispRes.status, 200, `Expected 200 from /api/dispositions, got ${dispRes.status}`);
    assert.equal(dispJson.stageId, 'contacted');
    assert.ok(dispJson.taskId, 'Expected follow-up taskId');

    const updatedLead = (await fakeDb.collection('leads').doc(leadId).get()).data();
    assert.equal(updatedLead.status, 'Callback');
    assert.equal(updatedLead.stageId, 'contacted');
    assert.equal(updatedLead.lastDisposition, 'Callback');

    const taskSnap = await fakeDb.collection('tasks').doc(dispJson.taskId).get();
    assert.equal(taskSnap.exists, true);
    assert.equal(taskSnap.data().workspaceId, WS_A);
    assert.equal(taskSnap.data().type, 'callback');
    assert.equal(taskSnap.data().priority, 'high');
    assert.equal(taskSnap.data().status, 'open');
    console.log(`[PASS] 3. Simulated Callback disposition -> lead stage="contacted", status="Callback", task=${dispJson.taskId}`);

    // ------------------------------------------------------------------
    // CHECK 4: Simulated STOP SMS reply suppresses future outbound attempts
    // ------------------------------------------------------------------
    const webhookUrl = `${baseUrl}/sms/webhook`;
    const stopPayload = { From: TEST_LEAD_PHONE, To: WORKSPACE_NUMBER, Body: 'STOP' };

    // 4a. Forged signature must fail closed (403)
    const forgedRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-twilio-signature': 'bad_sig' },
      body: new URLSearchParams(stopPayload),
    });
    assert.equal(forgedRes.status, 403, 'Forged SMS webhook should be rejected');

    // 4b. Validly signed STOP webhook records permanent suppression
    const validSig = computeTwilioSignature(TEST_AUTH_TOKEN, webhookUrl, stopPayload);
    const stopRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'x-twilio-signature': validSig },
      body: new URLSearchParams(stopPayload),
    });
    assert.equal(stopRes.status, 200);
    const stopXml = await stopRes.text();
    assert.ok(stopXml.includes('unsubscribed'), 'Expected unsubscribe TwiML confirmation');

    const supSnap = await fakeDb.collection('suppressions').doc(`${WS_A}_15550002222`).get();
    assert.equal(supSnap.exists, true, 'Expected permanent suppression record in Firestore');
    assert.equal(supSnap.data().permanent, true);

    const suppressedLead = (await fakeDb.collection('leads').doc(leadId).get()).data();
    assert.equal(suppressedLead.dnc, true);
    assert.equal(suppressedLead.smsOptOut, true);

    // 4c. Outbound SMS pre-send check blocks suppressed number (zero Twilio API calls)
    const smsRes = await fetch(`${baseUrl}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid_caller_token' },
      body: JSON.stringify({ to: TEST_LEAD_PHONE, leadId, body: 'Should be blocked' }),
    });
    const smsJson = await smsRes.json();
    assert.equal(smsRes.status, 403);
    assert.equal(smsJson.code, 'SUPPRESSED_NUMBER');
    assert.equal(twilioSmsCalls, 0, 'Mock Twilio client must NOT be called for suppressed numbers');

    // 4d. Outbound Voice pre-dial check blocks suppressed number (even WITHOUT leadId)
    const voiceRes = await fetch(`${baseUrl}/voice`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        From: `client:ws_${WS_A}__uid_${CALLER_UID}`,
        To: TEST_LEAD_PHONE,
      }),
    });
    const voiceXml = await voiceRes.text();
    assert.equal(voiceRes.status, 200);
    assert.ok(voiceXml.includes('Do Not Call'), 'Expected DNC refusal message in TwiML');
    assert.ok(!voiceXml.includes('<Dial'), 'TwiML must NOT include <Dial> for suppressed number');

    console.log('[PASS] 4. Simulated STOP SMS -> permanent suppression saved; outbound SMS (403) & Voice (no <Dial>) blocked; 0 live calls/SMS sent');
    console.log('\nALL 4 QA CHECKS PASSED.\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

runQA().catch((err) => {
  console.error('\n[FAIL] QA checklist failed:', err);
  process.exit(1);
});
