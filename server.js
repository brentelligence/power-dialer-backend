import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import twilio from 'twilio';
import { pathToFileURL } from 'url';
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';

dotenv.config();

const OPT_OUT_KEYWORDS = new Set([
  'STOP',
  'STOPALL',
  'UNSUBSCRIBE',
  'CANCEL',
  'END',
  'QUIT',
  'REVOKE',
  'OPTOUT',
]);

const VALID_DISPOSITIONS = new Set(['No Answer', 'Voicemail', 'Callback', 'DNC', 'Qualified']);

export function formatUsPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return String(raw || '').trim();
}

export function extractAreaCode(e164) {
  const m = String(e164 || '').match(/^\+1(\d{3})\d{7}$/);
  return m ? m[1] : null;
}

export function parseClientIdentity(fromField) {
  // Matches Twilio Client identity "client:ws_<workspaceId>__uid_<uid>"
  const m = String(fromField || '').match(/^client:ws_([A-Za-z0-9_-]+)__uid_([A-Za-z0-9_-]+)$/);
  return m ? { workspaceId: m[1], uid: m[2] } : null;
}

export function isOptOutMessage(body) {
  const firstWord = String(body || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)[0];
  return OPT_OUT_KEYWORDS.has(firstWord);
}

export function suppressionDocId(workspaceId, e164) {
  const digits = String(e164 || '').replace(/\D/g, '');
  return `${workspaceId}_${digits}`;
}

export function createApp(overrides = {}) {
  const app = express();
  app.use(cors());
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  const env = { ...process.env, ...(overrides.env || {}) };
  const FIREBASE_PROJECT_ID = env.FIREBASE_PROJECT_ID || 'infinite-leads-crm-13d86';
  const FIRESTORE_DATABASE_ID = env.FIRESTORE_DATABASE_ID || 'infinite-leads-db';
  const PUBLIC_BASE_URL = env.PUBLIC_BASE_URL || 'https://power-dialer-backend.onrender.com';

  // Twilio credentials from environment (never hardcode secrets)
  const TWILIO_ACCOUNT_SID = env.TWILIO_ACCOUNT_SID;
  const TWILIO_AUTH_TOKEN = env.TWILIO_AUTH_TOKEN;
  const TWILIO_API_KEY = env.TWILIO_API_KEY;
  const TWILIO_API_SECRET = env.TWILIO_API_SECRET;
  const TWILIO_TWIML_APP_SID = env.TWILIO_TWIML_APP_SID;

  const twilioClient =
    overrides.twilioClient !== undefined
      ? overrides.twilioClient
      : TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
        ? twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
        : null;

  // Firebase Admin SDK targeting infinite-leads-crm-13d86 / infinite-leads-db
  let adminAuth = overrides.adminAuth !== undefined ? overrides.adminAuth : null;
  let db = overrides.db !== undefined ? overrides.db : null;

  if (overrides.db === undefined || overrides.adminAuth === undefined) {
    try {
      const adminApp = getApps().length
        ? getApps()[0]
        : initializeApp({
            credential: applicationDefault(),
            projectId: FIREBASE_PROJECT_ID,
          });
      if (overrides.adminAuth === undefined) adminAuth = getAuth(adminApp);
      if (overrides.db === undefined) db = getFirestore(adminApp, FIRESTORE_DATABASE_ID);
    } catch (err) {
      console.error('Firebase Admin SDK init failed:', err.message);
    }
  }

  async function requireAuth(req, res, next) {
    if (!adminAuth || !db) {
      return res.status(503).json({ error: 'Firebase Admin SDK is not initialized.' });
    }
    const match = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
    if (!match) {
      return res.status(401).json({ error: 'Missing Authorization Bearer token.' });
    }
    try {
      const decoded = await adminAuth.verifyIdToken(match[1]);
      const userSnap = await db.collection('users').doc(decoded.uid).get();
      const profile = userSnap.exists ? userSnap.data() : null;
      const workspaceId = profile?.workspaceId || decoded.workspaceId || null;
      const role = profile?.role || decoded.role || null;
      if (!workspaceId || !['admin', 'caller'].includes(role)) {
        return res.status(403).json({ error: 'User is not assigned to an active workspace.' });
      }
      req.user = { uid: decoded.uid, email: decoded.email || '', workspaceId, role };
      return next();
    } catch {
      return res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
    }
  }

  async function isNumberSuppressed(workspaceId, phoneRaw, leadData = null) {
    if (leadData?.dnc === true || leadData?.smsOptOut === true) return true;
    const e164 = formatUsPhone(phoneRaw);
    if (!workspaceId || !e164) return false;
    const snap = await db.collection('suppressions').doc(suppressionDocId(workspaceId, e164)).get();
    return snap.exists && snap.data()?.permanent === true;
  }

  async function recordPermanentSuppression({
    workspaceId,
    phone,
    reason,
    sourceText = '',
    leadId = null,
    actorUid = 'system',
  }) {
    const e164 = formatUsPhone(phone);
    if (!workspaceId || !e164) return null;

    const now = FieldValue.serverTimestamp();
    const supId = suppressionDocId(workspaceId, e164);
    const supRef = db.collection('suppressions').doc(supId);
    const batch = db.batch();

    batch.set(
      supRef,
      {
        workspaceId,
        phone: e164,
        channels: { sms: true, voice: true },
        permanent: true,
        reason,
        sourceText: String(sourceText || '').slice(0, 200),
        leadId,
        createdBy: actorUid,
        suppressedAt: now,
      },
      { merge: true }
    );

    const matchingLeads = await db
      .collection('leads')
      .where('workspaceId', '==', workspaceId)
      .where('phone', '==', e164)
      .get();

    matchingLeads.forEach((docSnap) => {
      batch.update(docSnap.ref, {
        dnc: true,
        smsOptOut: true,
        status: 'DNC',
        lastDisposition: 'DNC',
        suppressedAt: now,
        updatedAt: now,
      });
    });

    await batch.commit();
    return { suppressionId: supId, matchedLeads: matchingLeads.size };
  }

  async function resolveWorkspaceCallerId(workspaceId, destinationE164) {
    const telSnap = await db
      .collection('workspaces')
      .doc(workspaceId)
      .collection('settings')
      .doc('telephony')
      .get();

    if (!telSnap.exists) return null;
    const cfg = telSnap.data() || {};
    const areaCode = extractAreaCode(destinationE164);

    if (cfg.localPresenceEnabled && areaCode && cfg.localPresenceNumbers?.[areaCode]) {
      return {
        callerId: cfg.localPresenceNumbers[areaCode],
        matchedAreaCode: areaCode,
        source: 'local_presence',
      };
    }
    if (cfg.defaultCallerId) {
      return {
        callerId: cfg.defaultCallerId,
        matchedAreaCode: null,
        source: 'workspace_default',
      };
    }
    return null;
  }

  async function findWorkspaceIdByTwilioNumber(toE164) {
    const normalized = formatUsPhone(toE164);
    if (!normalized) return null;

    const settingsSnap = await db.collectionGroup('settings').get();
    for (const docSnap of settingsSnap.docs) {
      if (docSnap.id !== 'telephony') continue;
      const cfg = docSnap.data() || {};
      const localNumbers = Object.values(cfg.localPresenceNumbers || {}).map(formatUsPhone);
      if (formatUsPhone(cfg.defaultCallerId) === normalized || localNumbers.includes(normalized)) {
        return docSnap.ref.parent.parent?.id || null;
      }
    }
    return null;
  }

  function resolveDispositionTransition(disposition, lead, pipelineStages = []) {
    const stageIds = new Set(pipelineStages.map((s) => s.id));
    const pickStage = (candidates, fallback) => candidates.find((id) => stageIds.has(id)) || fallback;
    const isEntryStage = lead.stageId === 'new_lead' || lead.stageId === 'new';

    switch (disposition) {
      case 'No Answer':
        return {
          nextStageId: lead.stageId,
          leadPatch: { status: 'No Answer', lastDisposition: 'No Answer', callAttempts: FieldValue.increment(1) },
          task: {
            type: 'retry_call',
            title: `Retry call: ${lead.title || lead.contactName}`,
            priority: 'medium',
            status: 'open',
            dueOffsetHours: 4,
          },
        };
      case 'Voicemail':
        return {
          nextStageId: isEntryStage ? pickStage(['contacted'], lead.stageId) : lead.stageId,
          leadPatch: { status: 'Voicemail', lastDisposition: 'Voicemail', callAttempts: FieldValue.increment(1) },
          task: {
            type: 'voicemail_followup',
            title: `Follow up after voicemail: ${lead.title || lead.contactName}`,
            priority: 'medium',
            status: 'open',
            dueOffsetHours: 24,
          },
        };
      case 'Callback':
        return {
          nextStageId: isEntryStage ? pickStage(['contacted'], lead.stageId) : lead.stageId,
          leadPatch: { status: 'Callback', lastDisposition: 'Callback', callAttempts: FieldValue.increment(1) },
          task: {
            type: 'callback',
            title: `Scheduled callback: ${lead.title || lead.contactName}`,
            priority: 'high',
            status: 'open',
            dueOffsetHours: 24,
          },
        };
      case 'DNC':
        return {
          nextStageId: pickStage(['lost', 'closed'], lead.stageId),
          leadPatch: {
            status: 'DNC',
            lastDisposition: 'DNC',
            dnc: true,
            smsOptOut: true,
            outcome: 'lost',
            suppressedAt: FieldValue.serverTimestamp(),
            callAttempts: FieldValue.increment(1),
          },
          task: {
            type: 'dnc_audit',
            title: `DNC suppression logged: ${lead.title || lead.contactName}`,
            priority: 'low',
            status: 'completed',
            dueOffsetHours: 0,
          },
        };
      case 'Qualified':
        return {
          nextStageId: pickStage(['qualified', 'motivated'], lead.stageId),
          leadPatch: { status: 'Qualified', lastDisposition: 'Qualified', callAttempts: FieldValue.increment(1) },
          task: {
            type: 'qualified_followup',
            title: `Send offer / proposal: ${lead.title || lead.contactName}`,
            priority: 'high',
            status: 'open',
            dueOffsetHours: 2,
          },
        };
      default:
        return null;
    }
  }

  // Authenticated Webhook endpoint for Zapier / Web Forms to push leads into a specific workspace
  app.post('/api/leads', async (req, res) => {
    try {
      if (!db) return res.status(503).json({ error: 'Database unavailable.' });
      const apiKey = req.headers['x-workspace-api-key'];
      const {
        workspaceId,
        name,
        phone,
        property,
        email,
        source,
        market,
        sms_consent,
        terms_consent,
        customFields,
      } = req.body || {};
      if (!workspaceId || !apiKey) {
        return res.status(401).json({ error: 'workspaceId and x-workspace-api-key header are required.' });
      }

      const webhookCfg = await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('settings')
        .doc('webhooks')
        .get();
      if (!webhookCfg.exists || webhookCfg.data()?.apiKey !== apiKey) {
        return res.status(403).json({ error: 'Invalid workspace webhook credentials.' });
      }

      const wsSnap = await db.collection('workspaces').doc(workspaceId).get();
      if (!wsSnap.exists) return res.status(404).json({ error: 'Workspace not found.' });
      const defaultPipelineId = wsSnap.data()?.defaultPipelineId;
      const pipeSnap = defaultPipelineId ? await db.collection('pipelines').doc(defaultPipelineId).get() : null;
      const firstStageId = pipeSnap?.exists
        ? [...(pipeSnap.data().stages || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0]?.id
        : null;
      if (!defaultPipelineId || !firstStageId) {
        return res.status(400).json({ error: 'Workspace has no default pipeline/stage configured.' });
      }

      const formattedPhone = phone ? formatUsPhone(phone) : '';
      const suppressed = formattedPhone ? await isNumberSuppressed(workspaceId, formattedPhone) : false;

      const mergedCustomFields = {
        ...(customFields && typeof customFields === 'object' ? customFields : {}),
        ...(sms_consent !== undefined ? { sms_consent: Boolean(sms_consent) } : {}),
        ...(terms_consent !== undefined ? { terms_consent: Boolean(terms_consent) } : {}),
        ...(sms_consent || terms_consent ? { consent_recorded_at: new Date().toISOString() } : {}),
      };

      const today = new Date().toISOString().split('T')[0];
      const now = FieldValue.serverTimestamp();
      const docRef = await db.collection('leads').add({
        workspaceId,
        pipelineId: defaultPipelineId,
        stageId: firstStageId,
        title: property || name || 'New Webhook Lead',
        contactName: name || 'Unknown Contact',
        ...(property ? { address: property } : {}),
        ...(formattedPhone ? { phone: formattedPhone } : {}),
        ...(email ? { email } : {}),
        ...(market ? { market } : {}),
        ...(suppressed ? { dnc: true, smsOptOut: true, status: 'DNC', suppressedAt: now } : {}),
        dialerEligible: Boolean(formattedPhone) && !suppressed,
        source: source || 'Zapier Webhook',
        dateAdded: today,
        date_pulled: today,
        customFields: mergedCustomFields,
        createdAt: now,
        updatedAt: now,
      });
      res.status(200).json({ success: true, id: docRef.id, workspaceId, suppressed });
    } catch (err) {
      console.error('Error writing lead to Firestore:', err);
      res.status(500).json({ error: err.message });
    }
  });

  // Authenticated Call Disposition endpoint: updates lead stage/status + follow-up task + permanent DNC suppression
  app.post('/api/dispositions', requireAuth, async (req, res) => {
    try {
      const { leadId, disposition, notes = '', callbackAt = null, callSid = null, durationSec = null } = req.body || {};
      if (!leadId || !VALID_DISPOSITIONS.has(disposition)) {
        return res.status(400).json({
          error: `leadId and valid disposition (${[...VALID_DISPOSITIONS].join(', ')}) are required.`,
        });
      }

      const leadRef = db.collection('leads').doc(leadId);
      const leadSnap = await leadRef.get();
      if (!leadSnap.exists) return res.status(404).json({ error: 'Lead not found.' });

      const lead = leadSnap.data();
      if (lead.workspaceId !== req.user.workspaceId) {
        return res.status(403).json({ error: 'Lead does not belong to your workspace.' });
      }

      const pipeSnap = lead.pipelineId ? await db.collection('pipelines').doc(lead.pipelineId).get() : null;
      const stages = pipeSnap?.exists ? pipeSnap.data().stages || [] : [];
      const transition = resolveDispositionTransition(disposition, lead, stages);

      const now = FieldValue.serverTimestamp();
      const dueDate =
        disposition === 'Callback' && callbackAt && !Number.isNaN(Date.parse(callbackAt))
          ? new Date(callbackAt)
          : new Date(Date.now() + transition.task.dueOffsetHours * 60 * 60 * 1000);

      const taskRef = db.collection('tasks').doc();
      const callLogRef = db.collection('call_logs').doc();
      const batch = db.batch();

      batch.update(leadRef, {
        ...transition.leadPatch,
        stageId: transition.nextStageId,
        ...(notes ? { notes } : {}),
        updatedAt: now,
      });

      batch.set(taskRef, {
        workspaceId: req.user.workspaceId,
        leadId,
        pipelineId: lead.pipelineId || null,
        type: transition.task.type,
        title: transition.task.title,
        notes,
        disposition,
        priority: transition.task.priority,
        status: transition.task.status,
        assignedTo: req.user.uid,
        dueAt: Timestamp.fromDate(dueDate),
        createdBy: req.user.uid,
        createdAt: now,
        updatedAt: now,
      });

      batch.set(callLogRef, {
        workspaceId: req.user.workspaceId,
        leadId,
        callerUid: req.user.uid,
        callSid: callSid || null,
        disposition,
        notes,
        durationSec: typeof durationSec === 'number' ? durationSec : null,
        taskId: taskRef.id,
        createdAt: now,
      });

      await batch.commit();

      let suppression = null;
      if (disposition === 'DNC' && lead.phone) {
        suppression = await recordPermanentSuppression({
          workspaceId: req.user.workspaceId,
          phone: lead.phone,
          reason: 'dnc_disposition',
          sourceText: notes || 'DNC call disposition',
          leadId,
          actorUid: req.user.uid,
        });
      }

      return res.status(200).json({
        ok: true,
        leadId,
        stageId: transition.nextStageId,
        disposition,
        taskId: taskRef.id,
        dueAt: dueDate.toISOString(),
        suppression,
      });
    } catch (err) {
      console.error('Error recording disposition:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  // Inbound Twilio SMS webhook: handles STOP / UNSUBSCRIBE opt-outs immediately & permanently
  app.post('/sms/webhook', async (req, res) => {
    try {
      if (!db) return res.status(503).send('Database unavailable');
      if (!TWILIO_AUTH_TOKEN) {
        return res.status(503).send('TWILIO_AUTH_TOKEN is not configured');
      }

      const signature = req.headers['x-twilio-signature'] || '';
      const fullUrl = new URL(req.originalUrl, PUBLIC_BASE_URL).toString();
      const isValidSig = twilio.validateRequest(TWILIO_AUTH_TOKEN, signature, fullUrl, req.body || {});
      if (!isValidSig) {
        return res.status(403).send('Invalid Twilio signature');
      }

      const from = formatUsPhone(req.body?.From);
      const to = formatUsPhone(req.body?.To);
      const body = String(req.body?.Body || '');
      const twiml = new twilio.twiml.MessagingResponse();

      if (from && to && isOptOutMessage(body)) {
        const workspaceId = await findWorkspaceIdByTwilioNumber(to);
        if (workspaceId) {
          await recordPermanentSuppression({
            workspaceId,
            phone: from,
            reason: 'sms_stop',
            sourceText: body,
            actorUid: 'twilio_sms_webhook',
          });
        } else {
          console.warn(`Opt-out SMS from ${from} to unmapped Twilio number ${to}`);
        }
        twiml.message('You have been unsubscribed and will no longer receive messages or calls from us.');
      }

      return res.type('text/xml').send(twiml.toString());
    } catch (err) {
      console.error('Error handling inbound SMS webhook:', err);
      return res.status(500).send('Internal error');
    }
  });

  // Authenticated Outbound SMS endpoint with mandatory pre-send suppression/DNC check
  app.post('/api/sms/send', requireAuth, async (req, res) => {
    try {
      if (!twilioClient) {
        return res.status(503).json({ error: 'Twilio messaging client is not configured.' });
      }

      const { to, body, leadId = null } = req.body || {};
      if (!to || !body || !String(body).trim()) {
        return res.status(400).json({ error: 'Destination phone ("to") and message "body" are required.' });
      }

      const formattedTo = formatUsPhone(to);
      let leadData = null;

      if (leadId) {
        const leadSnap = await db.collection('leads').doc(leadId).get();
        if (!leadSnap.exists || leadSnap.data()?.workspaceId !== req.user.workspaceId) {
          return res.status(404).json({ error: 'Lead not found in your workspace.' });
        }
        leadData = leadSnap.data();
      }

      const suppressed = await isNumberSuppressed(req.user.workspaceId, formattedTo, leadData);
      if (suppressed) {
        return res.status(403).json({
          error: 'Number is permanently suppressed (DNC / SMS Opt-Out).',
          code: 'SUPPRESSED_NUMBER',
        });
      }

      const resolved = await resolveWorkspaceCallerId(req.user.workspaceId, formattedTo);
      if (!resolved?.callerId) {
        return res.status(400).json({ error: 'No outbound SMS/caller ID configured for this workspace.' });
      }

      const message = await twilioClient.messages.create({
        from: resolved.callerId,
        to: formattedTo,
        body: String(body).trim(),
      });

      return res.status(200).json({
        ok: true,
        sid: message.sid,
        from: resolved.callerId,
        to: formattedTo,
      });
    } catch (err) {
      console.error('Error sending SMS:', err);
      return res.status(500).json({ error: err.message });
    }
  });

  app.post('/voice', async (req, res) => {
    const to = req.body.To;
    const leadId = req.body.leadId || null;
    const response = new twilio.twiml.VoiceResponse();

    try {
      if (!db) {
        response.say('Dialer backend database is not configured.');
        return res.type('text/xml').send(response.toString());
      }
      if (!to) {
        response.say('No phone number provided.');
        return res.type('text/xml').send(response.toString());
      }

      const identity = parseClientIdentity(req.body.From);
      if (!identity) {
        response.say('Unauthorized dialer session.');
        return res.type('text/xml').send(response.toString());
      }

      let leadData = null;
      if (leadId) {
        const leadSnap = await db.collection('leads').doc(leadId).get();
        if (!leadSnap.exists || leadSnap.data()?.workspaceId !== identity.workspaceId) {
          response.say('Lead not found in your workspace.');
          return res.type('text/xml').send(response.toString());
        }
        leadData = leadSnap.data();
      }

      const formattedTo = formatUsPhone(to);

      const suppressed = await isNumberSuppressed(identity.workspaceId, formattedTo, leadData);
      if (suppressed) {
        response.say('This number is permanently suppressed on the Do Not Call list.');
        return res.type('text/xml').send(response.toString());
      }

      const resolved = await resolveWorkspaceCallerId(identity.workspaceId, formattedTo);
      if (!resolved?.callerId) {
        response.say('No outbound caller ID is configured for your workspace.');
        return res.type('text/xml').send(response.toString());
      }

      const dial = response.dial({ callerId: resolved.callerId, answerOnBridge: true });
      const amdUrl = new URL('/amd-callback', PUBLIC_BASE_URL);
      amdUrl.searchParams.set('workspaceId', identity.workspaceId);
      if (leadId) amdUrl.searchParams.set('leadId', leadId);

      dial.number(
        {
          machineDetection: 'Enable',
          amdStatusCallback: amdUrl.toString(),
          amdStatusCallbackMethod: 'POST',
        },
        formattedTo
      );
      console.log(`Outbound call ws=${identity.workspaceId} callerId=${resolved.callerId} (${resolved.source}) to=${formattedTo}`);
    } catch (err) {
      console.error('Error generating TwiML:', err);
      response.say('An error occurred placing your call.');
    }

    res.set('Content-Type', 'text/xml');
    res.send(response.toString());
  });

  app.post('/amd-callback', async (req, res) => {
    const { AnsweredBy, CallSid } = req.body || {};
    const { workspaceId, leadId } = req.query || {};
    console.log('AMD Callback:', { AnsweredBy, CallSid, workspaceId, leadId });

    if (db && workspaceId && leadId && AnsweredBy === 'machine_start') {
      try {
        const leadRef = db.collection('leads').doc(String(leadId));
        const snap = await leadRef.get();
        if (snap.exists && snap.data()?.workspaceId === workspaceId) {
          await leadRef.update({ lastAmdResult: 'machine_start', updatedAt: FieldValue.serverTimestamp() });
        }
      } catch (err) {
        console.error('AMD Firestore update failed:', err.message);
      }
    }
    res.sendStatus(200);
  });

  app.get('/token', requireAuth, (req, res) => {
    if (!TWILIO_ACCOUNT_SID || !TWILIO_API_KEY || !TWILIO_API_SECRET || !TWILIO_TWIML_APP_SID) {
      return res.status(500).json({ error: 'Missing Twilio credentials in environment variables.' });
    }

    const AccessToken = twilio.jwt.AccessToken;
    const VoiceGrant = AccessToken.VoiceGrant;
    const voiceGrant = new VoiceGrant({
      outgoingApplicationSid: TWILIO_TWIML_APP_SID,
      incomingAllow: true,
    });

    const identity = `ws_${req.user.workspaceId}__uid_${req.user.uid}`;
    const token = new AccessToken(TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, { identity });
    token.addGrant(voiceGrant);

    res.json({ token: token.toJwt(), identity, workspaceId: req.user.workspaceId });
  });

  return app;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = process.env.PORT || 3001;
  const app = createApp();
  app.listen(port, () => {
    console.log(
      `Power Dialer backend running on port ${port} (${process.env.FIREBASE_PROJECT_ID || 'infinite-leads-crm-13d86'}/${process.env.FIRESTORE_DATABASE_ID || 'infinite-leads-db'})`
    );
  });
}
