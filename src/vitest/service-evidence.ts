import { summarizeContainer, type ComposeClient } from "../core/compose.ts";
import type { Evidence } from "./evidence.ts";

export type ServiceEvidenceOptions = {
  /** Compose services to inspect. When omitted, collects every container in the stack. */
  services?: readonly string[];
  /** Lines per service log. Defaults to 100. */
  tailLines?: number;
};

export type ServiceEvidenceClient = Pick<ComposeClient, "ps" | "logs">;

/** Registers lazy collectors, so they inspect the failed state before fixture cleanup. */
export const addServiceEvidence = (
  evidence: Pick<Evidence, "add">,
  client: ServiceEvidenceClient,
  options: ServiceEvidenceOptions = {}
): void => {
  const { services, tailLines = 100 } = options;
  const description = services && services.length > 0 ? `for ${services.join(", ")}` : "in stack";

  const containers = () => client.ps({ services, all: true });

  evidence.add(`containers ${description}`, async () => {
    const list = await containers();
    if (list.length === 0) return "(no containers)";
    return list
      .map((container) => `${container.service}/${container.name} ${JSON.stringify(summarizeContainer(container))}`)
      .join("\n");
  });

  evidence.add(
    `logs ${description}`,
    async () => {
      const targetServices =
        services && services.length > 0 ? [...services] : [...new Set((await containers()).map((c) => c.service))];
      if (targetServices.length === 0) return "(no services)";
      const sections = await Promise.all(
        targetServices.map(async (service) => {
          const text = await client
            .logs(service, { tailLines })
            .catch((error: unknown) => `could not read: ${String(error)}`);
          return `${service}:\n${text}`;
        })
      );
      return sections.join("\n");
    },
    { mayContainSensitiveData: true }
  );
};
