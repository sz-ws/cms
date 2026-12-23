export function format(
  msg: string,
  params?: Record<string, string | number>,
): string {
  if (!params) return msg;
  return msg.replace(/\{(\w+)\}/g, (_, key) => {
    return params[key] !== undefined ? String(params[key]) : `{${key}}`;
  });
}
