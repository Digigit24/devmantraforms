// Runs once when the server starts: retries form submissions the CRM has not confirmed yet.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startDeliveryLoop } = await import('@/lib/agentic-forms/crm-delivery');
    startDeliveryLoop();
  }
}
