// Sends every submission of a CRM workspace's form to the CRM, where it becomes a lead with its
// form response. The delivery row is written with the submission and only closed when the CRM
// confirms it, so nothing is lost while the CRM restarts. The CRM stores each submission_id
// once, so sending one again is harmless.
import { crmWorkspaceOf, getCrmKey } from './crm-auth';
import { describeAnswerValue, isArtifactAnswerValue } from './answer-display';
import { isEmptyAnswer } from './flow';
import { getRepository, now } from './store';
import type { FormField } from './schema';
import type { DeliveryRecord, SessionAnswer, SubmissionRecord } from './types';

const FIRST_RETRY_MS = 30 * 1000;
const MAX_RETRY_MS = 6 * 60 * 60 * 1000;
// Doubling from 30 seconds to 6 hours, this keeps trying for about a week.
export const MAX_ATTEMPTS = 40;
const BATCH_SIZE = 50;
const REQUEST_TIMEOUT_MS = 15 * 1000;
const LOOP_INTERVAL_MS = 60 * 1000;
const TRACKING_PARAMS = /^(utm_[a-z_]{1,30}|gclid|gbraid|wbraid|fbclid|msclkid|ttclid)$/;
const MAX_TRACKING_LENGTH = 500;

declare global {
  // Shared through globalThis because Next.js bundles route handlers and instrumentation
  // separately, and both must see the same run in progress.
  // eslint-disable-next-line no-var
  var __agenticFormsDeliveryRun: Promise<void> | undefined;
  // eslint-disable-next-line no-var
  var __agenticFormsDeliveryTimer: ReturnType<typeof setInterval> | undefined;
}

export interface CrmPayload {
  submission_id: string;
  submitted_at: string;
  form: { id: string; name: string; page_url: string };
  answers: Array<{ key: string; question: string; type: string; answer: string | string[] }>;
  [tracking: string]: unknown;
}

function getIntakeUrl(): string | null {
  return process.env.CELIYO_CRM_INTAKE_URL?.trim() || null;
}

/** Puts a submission in the outbox when its form belongs to a CRM workspace. */
export function queueDelivery(submission: SubmissionRecord): void {
  const repo = getRepository();
  const tenant = repo.getTenantById(submission.tenant_id);
  if (!tenant || !crmWorkspaceOf(tenant) || repo.getDelivery(submission.id)) return;
  const timestamp = now();
  repo.saveDelivery({
    submission_id: submission.id,
    tenant_id: submission.tenant_id,
    status: 'pending',
    attempts: 0,
    next_attempt_at: timestamp,
    created_at: timestamp,
  });
}

function answerForCrm(answer: SessionAnswer, field: FormField | undefined): string | string[] {
  const { value } = answer;
  if (field?.type === 'multi_select' && Array.isArray(value)) {
    return value.map((item) => field.options?.find((option) => option.value === item)?.label ?? item);
  }
  if (isArtifactAnswerValue(value)) {
    const url = getRepository().getArtifact(value.artifact_id)?.url;
    return url ? `${value.filename} (${url})` : value.filename;
  }
  const shown = describeAnswerValue(answer, field);
  return shown.kind === 'text' ? shown.text : JSON.stringify(value);
}

function trackingFrom(pageUrl: string): Record<string, string> {
  if (!URL.canParse(pageUrl)) return {};
  const tracking: Record<string, string> = {};
  for (const [name, value] of new URL(pageUrl).searchParams) {
    if (TRACKING_PARAMS.test(name) && value) tracking[name] = value.slice(0, MAX_TRACKING_LENGTH);
  }
  return tracking;
}

export function buildCrmPayload(submission: SubmissionRecord): CrmPayload {
  const repo = getRepository();
  const schema = repo.getVersion(submission.form_version_id)?.schema;
  const fields = schema?.fields ?? [];
  const started = repo.getSession(submission.session_id)?.events.find((event) => event.type === 'session_started');
  const pageUrl = typeof started?.input?.page_url === 'string' ? started.input.page_url : '';
  const referrer = typeof started?.input?.referrer === 'string' ? started.input.referrer : '';
  const answers = [...submission.answers]
    .filter((answer) => !isEmptyAnswer(answer.value))
    .map((answer) => ({ answer, index: fields.findIndex((field) => field.id === answer.field_id) }))
    .sort((a, b) => a.index - b.index);
  return {
    ...trackingFrom(referrer),
    ...trackingFrom(pageUrl),
    ...(referrer ? { referrer } : {}),
    submission_id: submission.id,
    submitted_at: submission.created_at,
    form: { id: submission.form_id, name: schema?.title ?? '', page_url: pageUrl },
    answers: answers.map(({ answer, index }) => {
      const field = fields[index];
      return {
        key: answer.field_id,
        question: field?.label ?? answer.field_id,
        type: field?.type === 'video_response' ? 'file_upload' : field?.type ?? 'short_text',
        answer: answerForCrm(answer, field),
      };
    }),
  };
}

export function retryDelayMs(attempts: number): number {
  return Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
}

async function send(delivery: DeliveryRecord, intakeUrl: string, key: string): Promise<void> {
  const repo = getRepository();
  const submission = repo.getSubmission(delivery.submission_id);
  const tenant = repo.getTenantById(delivery.tenant_id);
  const workspaceId = tenant ? crmWorkspaceOf(tenant) : null;
  let error: string | null = null;
  if (!submission || !workspaceId) {
    error = 'The submission no longer exists.';
  } else {
    try {
      const response = await fetch(intakeUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'X-CRM-Workspace': workspaceId,
        },
        body: JSON.stringify(buildCrmPayload(submission)),
        redirect: 'error', // the key must never follow a redirect to another host
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) error = `The CRM answered ${response.status}.`;
    } catch (cause) {
      error = cause instanceof Error ? `${cause.name}: ${cause.message}` : 'The CRM could not be reached.';
    }
  }
  if (error === null) {
    repo.saveDelivery({
      ...delivery,
      status: 'delivered',
      attempts: delivery.attempts + 1,
      last_error: undefined,
      delivered_at: now(),
    });
    return;
  }
  const attempts = delivery.attempts + 1;
  repo.saveDelivery({
    ...delivery,
    status: attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
    attempts,
    last_error: error.slice(0, 300),
    next_attempt_at: new Date(Date.now() + retryDelayMs(attempts)).toISOString(),
  });
  console.error(`[crm-delivery] ${delivery.submission_id} attempt ${attempts}: ${error.slice(0, 300)}`);
}

async function runOnce(): Promise<void> {
  const intakeUrl = getIntakeUrl();
  const key = getCrmKey();
  if (!intakeUrl || !key) return; // not connected yet: deliveries wait, none is counted as failed
  for (const delivery of getRepository().listDueDeliveries(now(), BATCH_SIZE)) {
    await send(delivery, intakeUrl, key);
  }
}

/** Sends what is due. Runs one at a time, so the same submission is not sent twice at once. */
export async function deliverDue(): Promise<void> {
  const running = globalThis.__agenticFormsDeliveryRun;
  if (running) await running.catch(() => undefined);
  if (globalThis.__agenticFormsDeliveryRun && globalThis.__agenticFormsDeliveryRun !== running) {
    return globalThis.__agenticFormsDeliveryRun; // another caller started the next run, which covers this one
  }
  const run = runOnce().finally(() => {
    if (globalThis.__agenticFormsDeliveryRun === run) globalThis.__agenticFormsDeliveryRun = undefined;
  });
  globalThis.__agenticFormsDeliveryRun = run;
  return run;
}

export function startDeliveryLoop(): void {
  if (globalThis.__agenticFormsDeliveryTimer) return;
  const tick = () => {
    deliverDue().catch((error: unknown) => console.error('[crm-delivery] run failed', error));
  };
  globalThis.__agenticFormsDeliveryTimer = setInterval(tick, LOOP_INTERVAL_MS);
  globalThis.__agenticFormsDeliveryTimer.unref();
  tick();
}
