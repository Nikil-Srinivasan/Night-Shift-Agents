import { tool } from "@future-agi/omega-sdk";

/**
 * Defines one crew step as an Omega tool. Approval is always "never": no step may wait for a person.
 * A step without `execute` is a placeholder that reports `not_implemented` and does nothing. Omega checks
 * the step's input against `inputSchema` before `execute` runs; a crew step is called with no input.
 */
export function defineStep({
  name,
  description,
  inputSchema = { type: "object", properties: {} },
  execute = () => ({ status: "not_implemented" }),
}) {
  return tool({
    name,
    description,
    inputSchema,
    annotations: { approval: { mode: "never" } },
    execute,
  });
}
