export function mutationKey(kind: string, value: unknown): string {
  if (kind !== "mutations") throw new Error("Idempotency keys are only for mutations.");
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw new Error("Use 1 to 128 letters, digits or . _ : - for the idempotency key.");
  }
  return value;
}

export const keyConflict = "Idempotency key already used for a different mutation or input.";
