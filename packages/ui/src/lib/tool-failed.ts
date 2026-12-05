/** Whether a tool call failed: assistant-ui's own flag (an app tool whose execute threw), or the
 *  call's ACP status, which the AG-UI tool result carries in its metadata (react-ag-ui puts it
 *  under providerMetadata.agui.messageMetadata). A call the turn ended while it ran keeps a
 *  pending or in-progress status. */
export function toolFailed(part: { isError?: boolean; providerMetadata?: unknown }): boolean {
  const status = acpStatus(part);
  return part.isError === true || (status !== undefined && status !== "completed");
}

/** The call's ACP status (pending, in_progress, completed, failed), if its result carried one. */
export function acpStatus(part: { providerMetadata?: unknown }): string | undefined {
  const meta = part.providerMetadata as
    | { agui?: { messageMetadata?: { acp?: { status?: string } } } }
    | undefined;
  return meta?.agui?.messageMetadata?.acp?.status;
}
