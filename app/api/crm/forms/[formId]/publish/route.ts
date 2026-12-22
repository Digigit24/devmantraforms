import { authenticateCrm } from '@/lib/agentic-forms/crm-auth';
import { crmJsonError, publishCrmForm } from '@/lib/agentic-forms/crm';
import { jsonOk } from '@/lib/agentic-forms/http';

export async function POST(request: Request, context: { params: Promise<{ formId: string }> }) {
  try {
    const tenant = authenticateCrm(request);
    const { formId } = await context.params;
    return jsonOk({ form: publishCrmForm(tenant, formId) });
  } catch (error) {
    return crmJsonError(error);
  }
}
