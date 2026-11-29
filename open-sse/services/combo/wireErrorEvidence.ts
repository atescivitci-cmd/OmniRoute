/**
 * R6 F8 (2026-11-29): may an upstream wire error from this target count as evidence that the
 * attempt produced nothing? Read from per-connection DATA (providerSpecificData
 * .wireErrorEvidence, see src/shared/constants/connectionRoutingEvidence.ts), never from the
 * provider or model name. Replaces the NVIDIA name predicates in the routing guard.
 */
import { parseModel } from "../model.ts";

/**
 * True when the target's connection data says wire errors are NOT evidence of
 * non-generation. A read failure answers true: the safe outcome is to stop, not to replay.
 */
export async function wireErrorsUnqualified(
  connectionId: string | null | undefined,
  provider: string | null | undefined,
  model: string
): Promise<boolean> {
  try {
    const resolvedProvider =
      typeof provider === "string" && provider.length > 0 ? provider : parseModel(model).provider;
    const { getConnectionWireErrorEvidence } = await import("../../../src/lib/db/providers.ts");
    return getConnectionWireErrorEvidence(connectionId, resolvedProvider) === "unqualified";
  } catch {
    return true;
  }
}
