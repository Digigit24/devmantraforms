import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import PublicFormRunner from '@/components/forms/PublicFormRunner';
import { isValidPreviewToken } from '@/lib/agentic-forms/crm-auth';
import { getForm } from '@/lib/agentic-forms/runtime';

interface PageProps {
  params: Promise<{ formId: string }>;
  searchParams: Promise<{ t?: string | string[] }>;
}

export const metadata: Metadata = {
  title: 'Form preview',
  robots: { index: false, follow: false },
};

// The form as it is being edited, for the CRM's editor. Opened with a signed link that
// expires; nothing typed here is saved or sent.
export default async function FormPreviewPage({ params, searchParams }: PageProps) {
  const { formId } = await params;
  const { t: token } = await searchParams;
  if (!isValidPreviewToken(formId, typeof token === 'string' ? token : undefined)) notFound();
  let schema;
  try {
    schema = getForm(formId).draft;
  } catch {
    notFound();
  }
  return <PublicFormRunner formId={formId} schema={schema} preview />;
}
