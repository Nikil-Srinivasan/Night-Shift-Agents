import { tool } from "@future-agi/omega-sdk";

/**
 * Defines one crew step as an Omega tool. Approval is always "never": no step may wait for a person.
 * A step without `execute` is a placeholder that reports `not_implemented` and does nothing.
 */
export function defineStep({ name, description, execute = () => ({ status: "not_implemented" }) }) {
  return tool({
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    annotations: { approval: { mode: "never" } },
    execute,
  });
}
