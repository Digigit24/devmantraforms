import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as listRoute, POST as createRoute } from '@/app/api/crm/forms/route';
import { GET as getRoute, PATCH as updateRoute } from '@/app/api/crm/forms/[formId]/route';
import { POST as archiveRoute } from '@/app/api/crm/forms/[formId]/archive/route';
import { POST as publishRoute } from '@/app/api/crm/forms/[formId]/publish/route';
import type { CrmForm } from '@/lib/agentic-forms/crm';
import { createPreviewToken, isValidPreviewToken } from '@/lib/agentic-forms/crm-auth';
import { buildCrmPayload, deliverDue, MAX_ATTEMPTS, retryDelayMs } from '@/lib/agentic-forms/crm-delivery';
import { completeSession, createForm, publishForm, startSession, submitAnswer } from '@/lib/agentic-forms/runtime';
import { getRepository } from '@/lib/agentic-forms/store';
import { config as middlewareConfig } from '@/middleware';
import { resetStore } from './helpers';

const KEY = 'k'.repeat(40);
const INTAKE = 'https://crm.example/api/intake/celiyo-forms/';
const WORKSPACE = 'fe81423b-a5bc-41d0-93bf-e311b7b71e1c';
const OTHER = '07a0e940-4fbd-4a79-8b4f-ad892ba958e7';

const definition = {
  title: 'Admission enquiry',
  fields: [
    { id: 'name', type: 'short_text', label: 'Your name', required: true },
    { id: 'phone', type: 'phone', label: 'Phone number', required: true },
    {
      id: 'course', type: 'multi_select', label: 'Which courses?',
      options: [{ label: 'VFX', value: 'vfx' }, { label: '3D Animation', value: '3d' }],
    },
    { id: 'note', type: 'long_text', label: 'Anything else?' },
  ],
};

function request(options: { workspace?: string | null; key?: string | null; body?: unknown } = {}) {
  const { workspace = WORKSPACE, key = KEY, body } = options;
  return new Request('https://forms.example/api/crm/forms', {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(key === null ? {} : { Authorization: `Bearer ${key}` }),
      ...(workspace === null ? {} : { 'X-CRM-Workspace': workspace }),
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

const at = (formId: string) => ({ params: Promise.resolve({ formId }) });

async function create(body: unknown = definition, workspace = WORKSPACE): Promise<CrmForm> {
  const response = await createRoute(request({ body, workspace }));
  expect(response.status).toBe(201);
  return (await response.json() as { form: CrmForm }).form;
}

function fill(formId: string) {
  const { session_id: id } = startSession(formId, undefined, undefined, {
    page_url: `https://forms.example/f/${formId}?utm_source=google&gclid=abc&secret=1`,
    referrer: 'https://client.example/admissions?utm_source=other&utm_campaign=dec',
  });
  submitAnswer(id, { field_id: 'name', value: 'Asha' });
  submitAnswer(id, { field_id: 'phone', value: '+91 98765 43210' });
  submitAnswer(id, { field_id: 'course', value: ['3d', 'vfx'] });
  submitAnswer(id, { field_id: 'note', value: '' });
  return completeSession(id);
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  resetStore();
  vi.stubEnv('CELIYO_CRM_KEY', KEY);
  vi.stubEnv('CELIYO_CRM_INTAKE_URL', INTAKE);
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', 'https://forms.example');
  fetchMock.mockReset().mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CRM authentication', () => {
  it.each([
    ['no key', { key: null }, 401],
    ['a wrong key', { key: 'x'.repeat(40) }, 401],
    ['no workspace', { workspace: null }, 400],
    ['a workspace that is not an id', { workspace: 'demo' }, 400],
  ])('refuses %s', async (_name, options, status) => {
    expect((await listRoute(request(options))).status).toBe(status);
  });

  it.each(['', 'too-short'])('stays off while the key is "%s"', async (key) => {
    vi.stubEnv('CELIYO_CRM_KEY', key);
    expect((await listRoute(request({ key: key || KEY }))).status).toBe(503);
  });

  it('is not behind the admin login, which has its own guard', () => {
    expect(middlewareConfig.matcher.some((path) => path.startsWith('/api/crm'))).toBe(false);
  });
});

describe('managing forms from the CRM', () => {
  it('creates a draft, publishes it, and keeps edits private until published again', async () => {
    const draft = await create();
    expect(draft).toMatchObject({ status: 'draft', version: 0, has_unpublished_changes: true, question_count: 4 });
    expect(draft.public_url).toBe(`https://forms.example/f/${draft.id}`);

    const published = await (await publishRoute(request({ body: {} }), at(draft.id))).json() as { form: CrmForm };
    expect(published.form).toMatchObject({ status: 'published', version: 1, has_unpublished_changes: false });

    const again = await (await publishRoute(request({ body: {} }), at(draft.id))).json() as { form: CrmForm };
    expect(again.form.version).toBe(1);

    const edited = await (await updateRoute(request({ body: { title: 'New title' } }), at(draft.id))).json() as { form: CrmForm };
    expect(edited.form).toMatchObject({ title: 'New title', version: 1, has_unpublished_changes: true });
    expect(edited.form.fields).toHaveLength(4);
  });

  it('archives and restores to the state the form had', async () => {
    const { id } = await create();
    const archive = async (archived: boolean) =>
      (await (await archiveRoute(request({ body: { archived } }), at(id))).json() as { form: CrmForm }).form.status;
    expect(await archive(true)).toBe('archived');
    expect(() => startSession(id)).toThrow('not published');
    expect(await archive(false)).toBe('draft');
    publishForm(id);
    expect(await archive(true)).toBe('archived');
    expect(await archive(false)).toBe('published');
  });

  it('keeps workspaces apart', async () => {
    const { id } = await create();
    expect((await getRoute(request({ workspace: OTHER }), at(id))).status).toBe(404);
    expect((await updateRoute(request({ workspace: OTHER, body: { title: 'x' } }), at(id))).status).toBe(404);
    expect((await publishRoute(request({ workspace: OTHER, body: {} }), at(id))).status).toBe(404);
    expect((await archiveRoute(request({ workspace: OTHER, body: { archived: true } }), at(id))).status).toBe(404);
    expect(await (await listRoute(request({ workspace: OTHER }))).json()).toEqual({ forms: [] });
    const own = await (await listRoute(request())).json() as { forms: CrmForm[] };
    expect(own.forms.map((form) => form.id)).toEqual([id]);
  });

  it('says where a definition is wrong', async () => {
    const response = await createRoute(request({ body: { title: 'T', fields: [{ id: 'c', type: 'single_select', label: 'C' }] } }));
    expect(response.status).toBe(400);
    const { error } = await response.json() as { error: { message: string } };
    expect(error.message).toContain('fields.0.options');
    expect((await createRoute(request({ body: { ...definition, owner_id: 'someone' } }))).status).toBe(400);
    expect((await createRoute(request({ body: 'not json' }))).status).toBe(400);
  });
});

describe('preview links', () => {
  it('open only their own form, and only until they expire', () => {
    vi.useFakeTimers();
    const token = createPreviewToken('form_a');
    expect(isValidPreviewToken('form_a', token)).toBe(true);
    expect(isValidPreviewToken('form_b', token)).toBe(false);
    expect(isValidPreviewToken('form_a', `9${token}`)).toBe(false);
    expect(isValidPreviewToken('form_a', undefined)).toBe(false);
    vi.advanceTimersByTime(13 * 60 * 60 * 1000);
    expect(isValidPreviewToken('form_a', token)).toBe(false);
  });
});

describe('delivering submissions to the CRM', () => {
  async function submitted() {
    const { id } = await create();
    publishForm(id);
    return fill(id);
  }

  it('sends the questions, the chosen labels and the campaign', async () => {
    const submission = await submitted();
    await deliverDue();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(INTAKE);
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${KEY}`, 'X-CRM-Workspace': WORKSPACE });
    const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      submission_id: submission.id,
      form: { id: submission.form_id, name: 'Admission enquiry' },
      utm_source: 'google', // the form's own address wins over the page it was opened from
      utm_campaign: 'dec',
      gclid: 'abc',
      answers: [
        { key: 'name', question: 'Your name', type: 'short_text', answer: 'Asha' },
        { key: 'phone', question: 'Phone number', type: 'phone', answer: '+91 98765 43210' },
        { key: 'course', question: 'Which courses?', type: 'multi_select', answer: ['3D Animation', 'VFX'] },
      ],
    });
    expect(payload).not.toHaveProperty('secret');
    expect(getRepository().getDelivery(submission.id)).toMatchObject({ status: 'delivered', attempts: 1 });
    await deliverDue();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the wording of the version that was answered', async () => {
    const submission = await submitted();
    await updateRoute(request({ body: { title: 'Renamed' } }), at(submission.form_id));
    publishForm(submission.form_id);
    expect(buildCrmPayload(submission).form.name).toBe('Admission enquiry');
  });

  it('keeps trying later when the CRM is down, then gives up', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
    const submission = await submitted();
    await deliverDue();
    await deliverDue();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getRepository().getDelivery(submission.id)).toMatchObject({
      status: 'pending', attempts: 1, last_error: 'The CRM answered 503.',
    });
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      vi.advanceTimersByTime(retryDelayMs(attempt));
      await deliverDue();
    }
    expect(getRepository().getDelivery(submission.id)).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS });
  });

  it('waits, without using up attempts, until the connection is set up', async () => {
    vi.stubEnv('CELIYO_CRM_INTAKE_URL', '');
    const submission = await submitted();
    await deliverDue();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getRepository().getDelivery(submission.id)).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it('does not send one submission twice when two callers overlap', async () => {
    await submitted();
    await Promise.all([deliverDue(), deliverDue(), deliverDue()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for a form that is not the CRM\'s', async () => {
    const form = publishForm(createForm(definition).id);
    const submission = fill(form.id);
    await deliverDue();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getRepository().getDelivery(submission.id)).toBeUndefined();
  });
});

describe('with the SQLite database', () => {
  it('keeps an unsent submission across a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'celiyo-crm-'));
    const restart = () => {
      globalThis.__agenticFormsSqliteRepository?.close();
      globalThis.__agenticFormsSqliteRepository = undefined;
    };
    restart();
    vi.stubEnv('CELIYO_DATABASE_PATH', join(dir, 'crm.sqlite'));
    try {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      const { id } = await create();
      publishForm(id);
      const submission = fill(id);
      await deliverDue();
      restart();
      const delivery = getRepository().getDelivery(submission.id);
      expect(delivery).toMatchObject({ status: 'pending', attempts: 1, last_error: 'TypeError: fetch failed' });
      expect(getRepository().listDueDeliveries(delivery?.next_attempt_at ?? '', 10)).toHaveLength(1);
      vi.useFakeTimers({ now: Date.parse(delivery?.next_attempt_at ?? '') + 1 });
      await deliverDue();
      expect(getRepository().getDelivery(submission.id)).toMatchObject({ status: 'delivered', attempts: 2 });
    } finally {
      restart();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
