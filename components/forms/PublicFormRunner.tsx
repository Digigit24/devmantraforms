'use client';

import { useState, type FormEvent } from 'react';
import {
  DEFAULT_RATING_MAX,
  DEFAULT_RATING_MIN,
  findNextField,
  normalizeAnswer,
  toQuestion,
  validateAnswer,
  type GivenAnswer,
} from '@/lib/agentic-forms/flow';
import type { AnswerValue, FormSchemaDefinition } from '@/lib/agentic-forms/schema';
import type { ArtifactRecord, NextStepQuestion, NextStepResponse, SubmissionRecord } from '@/lib/agentic-forms/types';

interface Props {
  formId: string;
  schema: FormSchemaDefinition;
  /** Runs the form entirely in the browser: no session, no upload, nothing saved. */
  preview?: boolean;
}

type Step = NextStepResponse['step'];

interface StartResponse {
  next_step: NextStepResponse;
}

interface AnswerResponse {
  next_step?: NextStepResponse;
  submission?: SubmissionRecord;
  error?: { message?: string };
}

interface ArtifactUploadResponse {
  artifact?: ArtifactRecord;
  error?: { message?: string };
}

const INPUT_CLASS = 'w-full rounded-md border border-slate-300 p-3 outline-none focus:border-brand-blue';
const CHOICE_CLASS =
  'flex cursor-pointer items-center gap-3 rounded-md border border-slate-200 p-3 hover:border-slate-300 has-[:checked]:border-brand-blue has-[:checked]:bg-blue-50';
const MAX_RATING_BUTTONS = 10;

export default function PublicFormRunner({ formId, schema, preview = false }: Props) {
  const [step, setStep] = useState<Step | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [previewAnswers, setPreviewAnswers] = useState<GivenAnswer[]>([]);
  const [value, setValue] = useState('');
  const [multiValue, setMultiValue] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitted, setIsSubmitted] = useState(false);

  const question = step && step.type !== 'completion' ? step : null;
  const isCompleteStep = step?.type === 'completion';
  const questionIndex = question ? schema.fields.findIndex((field) => field.id === question.id) : -1;
  const progress = isCompleteStep
    ? 100
    : question
      ? Math.max(5, Math.round((questionIndex / Math.max(1, schema.fields.length)) * 100))
      : 0;

  function show(next: Step) {
    setStep(next);
    setValue('');
    setMultiValue([]);
    setSelectedFile(null);
  }

  function showPreviewStep(answers: GivenAnswer[]) {
    setPreviewAnswers(answers);
    const next = findNextField(schema.fields, answers);
    show(next ? toQuestion(next) : { type: 'completion', prompt: 'All required steps have been answered.' });
  }

  function restartPreview() {
    setError(null);
    setIsSubmitted(false);
    showPreviewStep([]);
  }

  async function attempt(action: () => Promise<void>) {
    setIsBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setIsBusy(false);
    }
  }

  async function start() {
    if (preview) return showPreviewStep([]);
    const response = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        form_id: formId,
        page_url: window.location.href.slice(0, 2000),
        ...(document.referrer ? { referrer: document.referrer.slice(0, 2000) } : {}),
      }),
    });
    if (!response.ok) throw new Error('This form could not be opened. Please try again.');
    const data = await response.json() as StartResponse;
    setSessionId(data.next_step.session_id);
    show(data.next_step.step);
  }

  async function submit(current: NextStepQuestion) {
    if (preview) {
      const field = schema.fields.find((candidate) => candidate.id === current.id);
      if (!field) return;
      const given = normalizeAnswer(field, previewValue(current));
      validateAnswer(field, given, previewAnswers, schema.fields);
      return showPreviewStep([...previewAnswers, { field_id: field.id, value: given }]);
    }
    if (!sessionId) return;
    const data = await send('POST', {
      field_id: current.id,
      value: await buildAnswerValue(current, sessionId),
      idempotency_key: `${current.id}-${Date.now()}`,
    });
    if (!data.next_step) throw new Error('Answer was not accepted.');
    show(data.next_step.step);
  }

  async function complete() {
    if (!preview) await send('PATCH', { action: 'complete' });
    setIsSubmitted(true);
  }

  async function send(method: 'POST' | 'PATCH', body: Record<string, unknown>): Promise<AnswerResponse> {
    const response = await fetch(`/api/sessions/${sessionId}/answer`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json() as AnswerResponse;
    if (!response.ok) throw new Error(data.error?.message ?? 'Something went wrong. Please try again.');
    return data;
  }

  /** The answer for every type whose value does not need an upload. */
  function plainValue(current: NextStepQuestion): AnswerValue {
    if (current.type === 'number' || current.type === 'rating') return value === '' ? '' : Number(value);
    if (current.type === 'consent') return value === 'true';
    if (current.type === 'multi_select') return multiValue;
    return value;
  }

  function previewValue(current: NextStepQuestion): AnswerValue {
    if (!isFileQuestion(current)) return plainValue(current);
    if (!selectedFile) return '';
    return {
      artifact_id: 'preview',
      filename: selectedFile.name,
      content_type: selectedFile.type || 'application/octet-stream',
      size_bytes: selectedFile.size,
    };
  }

  async function buildAnswerValue(current: NextStepQuestion, session: string): Promise<AnswerValue> {
    if (!isFileQuestion(current)) return plainValue(current);
    if (!selectedFile) {
      if (current.required) throw new Error('Choose a file before submitting.');
      return '';
    }
    const artifact = await uploadArtifact(session, current, selectedFile);
    return {
      artifact_id: artifact.id,
      filename: artifact.filename,
      content_type: artifact.content_type,
      size_bytes: artifact.size_bytes,
      ...(artifact.duration_seconds ? { duration_seconds: artifact.duration_seconds } : {}),
    };
  }

  async function uploadArtifact(session: string, current: NextStepQuestion, file: File) {
    const body = new FormData();
    body.append('file', file);
    body.append('session_id', session);
    body.append('field_id', current.id);
    if (current.type === 'video_response') body.append('duration_seconds', '1');

    const response = await fetch('/api/artifacts/upload', { method: 'POST', body });
    const data = await response.json() as ArtifactUploadResponse;
    if (!response.ok || !data.artifact) {
      throw new Error(data.error?.message ?? 'Could not upload the file.');
    }
    return data.artifact;
  }

  /** Preview only: look at the next question without giving a valid answer to this one. */
  function skip(current: NextStepQuestion) {
    setError(null);
    const skipped: AnswerValue = current.type === 'consent' ? true : current.options?.[0]?.value ?? '';
    showPreviewStep([...previewAnswers, { field_id: current.id, value: skipped }]);
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (question && !isBusy) void attempt(() => submit(question));
  }

  return (
    <main className="min-h-screen bg-[#f6f7fb] px-5 py-8 text-[#182033]">
      <div className="mx-auto max-w-2xl">
        {preview && (
          <div className="mb-4 flex items-center justify-between gap-3 rounded-lg bg-amber-50 px-4 py-2 text-sm text-amber-900">
            <span>Preview. Nothing you enter is saved.</span>
            {step && (
              <button type="button" onClick={restartPreview} className="font-semibold underline underline-offset-2">
                Start again
              </button>
            )}
          </div>
        )}

        <div className="rounded-lg border border-slate-200 bg-white p-6">
          <h1 className="font-heading text-3xl font-black">{schema.title}</h1>
          {schema.description && <p className="mt-2 whitespace-pre-line text-sm leading-6 text-slate-600">{schema.description}</p>}
          <div
            role="progressbar"
            aria-label="Progress"
            aria-valuenow={progress}
            aria-valuemin={0}
            aria-valuemax={100}
            className="mt-5 h-2 overflow-hidden rounded-full bg-slate-100"
          >
            <div className="h-full bg-brand-blue transition-all" style={{ width: `${progress}%` }} />
          </div>
        </div>

        <div className="mt-5 rounded-lg border border-slate-200 bg-white p-6">
          {!step && !isSubmitted && (
            <button
              type="button"
              onClick={() => void attempt(start)}
              disabled={isBusy}
              className="w-full rounded-md bg-brand-blue px-5 py-3 font-semibold text-white disabled:opacity-50"
            >
              Start
            </button>
          )}

          {question && !isSubmitted && (
            <form key={question.id} onSubmit={onSubmit} noValidate>
              <h2 id="question" className="font-heading text-2xl font-black">
                {question.prompt}
                {!question.required && <span className="ml-2 font-body text-sm font-normal text-slate-500">(optional)</span>}
              </h2>
              {question.description && <p id="question-help" className="mt-2 text-sm text-slate-600">{question.description}</p>}
              <div className="mt-5">{renderInput(question)}</div>
              <div className="mt-5 flex items-center gap-4">
                <button
                  type="submit"
                  disabled={isBusy}
                  className="rounded-md bg-navy-deep px-5 py-3 text-sm font-semibold text-white disabled:opacity-50"
                >
                  Next
                </button>
                {preview && question.required && (
                  <button type="button" onClick={() => skip(question)} className="text-sm text-slate-600 underline underline-offset-2">
                    Skip in preview
                  </button>
                )}
              </div>
            </form>
          )}

          {isCompleteStep && !isSubmitted && (
            <div>
              <h2 className="font-heading text-2xl font-black">Ready to submit</h2>
              <p className="mt-2 text-sm text-slate-600">You have answered every question.</p>
              <button
                type="button"
                onClick={() => void attempt(complete)}
                disabled={isBusy}
                className="mt-5 rounded-md bg-emerald-700 px-5 py-3 text-sm font-semibold text-white disabled:opacity-50"
              >
                Submit
              </button>
            </div>
          )}

          {isSubmitted && (
            <div>
              <h2 className="font-heading text-2xl font-black">Thank you. Your response has been submitted successfully.</h2>
              <p className="mt-2 text-sm text-slate-600">
                {preview ? 'This was a preview, so nothing was saved.' : 'You can now close this page.'}
              </p>
            </div>
          )}

          {error && <p role="alert" className="mt-5 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        </div>
      </div>
    </main>
  );

  function renderInput(current: NextStepQuestion) {
    const described = {
      'aria-labelledby': 'question',
      ...(current.description ? { 'aria-describedby': 'question-help' } : {}),
    };
    if (current.type === 'single_select') {
      return (
        <div role="radiogroup" {...described} className="grid gap-2">
          {current.options?.map((option) => (
            <label key={option.value} className={CHOICE_CLASS}>
              <input
                type="radio"
                name={current.id}
                value={option.value}
                checked={value === option.value}
                onChange={() => setValue(option.value)}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      );
    }
    if (current.type === 'multi_select') {
      return (
        <div role="group" {...described} className="grid gap-2">
          {current.options?.map((option) => (
            <label key={option.value} className={CHOICE_CLASS}>
              <input
                type="checkbox"
                checked={multiValue.includes(option.value)}
                onChange={(event) => {
                  setMultiValue((chosen) => event.target.checked
                    ? [...chosen, option.value]
                    : chosen.filter((item) => item !== option.value));
                }}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </div>
      );
    }
    if (current.type === 'consent') {
      return (
        <label className={CHOICE_CLASS}>
          <input
            type="checkbox"
            checked={value === 'true'}
            onChange={(event) => setValue(event.target.checked ? 'true' : 'false')}
          />
          <span>I agree</span>
        </label>
      );
    }
    if (current.type === 'rating') {
      const min = current.validation.min ?? DEFAULT_RATING_MIN;
      const max = current.validation.max ?? DEFAULT_RATING_MAX;
      if (Number.isInteger(min) && Number.isInteger(max) && max >= min && max - min <= MAX_RATING_BUTTONS) {
        return (
          <div role="radiogroup" {...described} className="flex flex-wrap gap-2">
            {Array.from({ length: max - min + 1 }, (_, index) => String(min + index)).map((score) => (
              <label key={score} className={`${CHOICE_CLASS} min-w-12 justify-center`}>
                <input
                  type="radio"
                  name={current.id}
                  value={score}
                  checked={value === score}
                  onChange={() => setValue(score)}
                  className="sr-only"
                />
                <span>{score}</span>
              </label>
            ))}
          </div>
        );
      }
    }
    if (isFileQuestion(current)) {
      return (
        <input
          type="file"
          {...described}
          accept={current.type === 'video_response' ? 'video/*' : undefined}
          capture={current.type === 'video_response' ? 'user' : undefined}
          onChange={(event) => setSelectedFile(event.target.files?.[0] ?? null)}
          className={INPUT_CLASS}
        />
      );
    }
    if (current.type === 'long_text') {
      return (
        <textarea
          {...described}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          className={`${INPUT_CLASS} min-h-32`}
        />
      );
    }
    return (
      <input
        {...described}
        {...textInputProps(current.type)}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        className={INPUT_CLASS}
      />
    );
  }
}

function isFileQuestion(question: NextStepQuestion): boolean {
  return question.type === 'file_upload' || question.type === 'video_response';
}

function textInputProps(type: NextStepQuestion['type']) {
  if (type === 'email') return { type: 'email', autoComplete: 'email', inputMode: 'email' } as const;
  if (type === 'phone') return { type: 'tel', autoComplete: 'tel', inputMode: 'tel' } as const;
  if (type === 'date') return { type: 'date' } as const;
  if (type === 'number' || type === 'rating') return { type: 'number', inputMode: 'decimal', step: 'any' } as const;
  return { type: 'text' } as const;
}
