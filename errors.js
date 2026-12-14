export class RecordsError extends Error {}

export function safeMessage(error) {
  return error instanceof RecordsError
    ? error.message
    : "Unexpected records error";
}

export function requireValue(value, message) {
  if (!value) throw new RecordsError(message);
  return value;
}

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateKeys(object, allowed, message) {
  requireValue(
    isObject(object) &&
      Object.keys(object).every((key) => allowed.includes(key)),
    message,
  );
}
