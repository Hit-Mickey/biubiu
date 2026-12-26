export function webDavErrorMessage(error: unknown) {
  if (!(error instanceof Error)) return "WebDAV 操作失败";
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}
