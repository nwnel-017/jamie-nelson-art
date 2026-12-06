import { z } from "zod";
import { HandoffError } from "../http/errors";

export const PLANNING_WORKFLOW = "implement-design.yml";
export const TECHNICAL_PROMPT_VERSION = "image-implementation-v1";

const runner = z.enum(["codex", "claude-code"]);
type Runner = z.infer<typeof runner>;

export interface PlanningConfig {
  token: string;
  repository: string;
  repositoryId: string;
  workflowRef: string;
  sourceRef: string;
  backendUrl: string;
  model: string;
  implementationRunner: Runner;
  verificationRunner: Runner;
  verificationModel: string;
  promptVersion: string;
}

interface RuntimePlanningConfig {
  planningGithubToken: string;
  planningRepository: string;
  planningRepositoryId: string | number;
  planningWorkflowRef: string;
  planningSourceRef: string;
  planningBackendUrl: string;
  planningCodexModel: string;
  implementationRunner?: string;
  implementationModel?: string;
  verificationRunner?: string;
  verificationModel?: string;
  anthropicApiKey?: string;
}

export function readPlanningConfig(
  config: RuntimePlanningConfig,
): PlanningConfig {
  const branch = z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_./-]+$/);
  const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
  const implementationModel = config.implementationModel || config.planningCodexModel;
  const result = z
    .object({
      token: z.string().trim().min(1),
      repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
      // Nitro parses numeric environment values as numbers at runtime.
      repositoryId: z.union([
        z.string().regex(/^[1-9][0-9]*$/),
        z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      ]).transform(String),
      workflowRef: branch,
      sourceRef: branch,
      backendUrl: z.string().url(),
      model,
      implementationRunner: runner,
      verificationRunner: runner,
      verificationModel: model,
    })
    .superRefine((selection, context) => {
      for (const [field, selectedRunner, selectedModel] of [
        ["model", selection.implementationRunner, selection.model],
        ["verificationModel", selection.verificationRunner, selection.verificationModel],
      ] as const) {
        if ((selectedRunner === "claude-code") !== selectedModel.startsWith("claude-") ||
          (selectedRunner === "claude-code" && !config.anthropicApiKey?.trim())) {
          context.addIssue({ code: "custom", path: [field], message: "Invalid runner/model configuration" });
        }
      }
    })
    .safeParse({
      token: config.planningGithubToken,
      repository: config.planningRepository,
      repositoryId: config.planningRepositoryId,
      workflowRef: config.planningWorkflowRef,
      sourceRef: config.planningSourceRef,
      backendUrl: config.planningBackendUrl,
      model: implementationModel,
      implementationRunner: config.implementationRunner || "codex",
      verificationRunner: config.verificationRunner || "codex",
      verificationModel: config.verificationModel || config.planningCodexModel || implementationModel,
    });
  if (!result.success) {
    const environmentNames: Record<string, string> = {
      token: "NUXT_PLANNING_GITHUB_TOKEN",
      repository: "NUXT_PLANNING_REPOSITORY",
      repositoryId: "NUXT_PLANNING_REPOSITORY_ID",
      workflowRef: "NUXT_PLANNING_WORKFLOW_REF",
      sourceRef: "NUXT_PLANNING_SOURCE_REF",
      backendUrl: "NUXT_PLANNING_BACKEND_URL",
      model: config.implementationModel ? "NUXT_IMPLEMENTATION_MODEL" : "NUXT_PLANNING_CODEX_MODEL",
      implementationRunner: "NUXT_IMPLEMENTATION_RUNNER",
      verificationRunner: "NUXT_VERIFICATION_RUNNER",
      verificationModel: "NUXT_VERIFICATION_MODEL",
    };
    const fields = [...new Set(result.error.issues.map(
      (issue) => environmentNames[String(issue.path[0])] ?? "planning configuration",
    ))];
    console.error("[canva-publisher] planning.configuration.invalid", { fields });
    throw new HandoffError(
      503,
      `Missing or invalid planning settings: ${fields.join(", ")}. Restart the backend after updating its environment.`,
      "PLANNING_NOT_CONFIGURED",
    );
  }
  const url = new URL(result.data.backendUrl);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new HandoffError(
      503,
      "The technical planning backend must be a public HTTPS origin.",
    );
  }
  return {
    ...result.data,
    backendUrl: url.origin,
    promptVersion: TECHNICAL_PROMPT_VERSION,
  };
}

function githubHeaders(config: PlanningConfig) {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${config.token}`,
    "X-GitHub-Api-Version": "2026-03-10",
    "Content-Type": "application/json",
  };
}

export async function resolvePlanningCommit(
  config: PlanningConfig,
  designId: string,
  request: typeof fetch = fetch,
): Promise<string> {
  const repository = `https://api.github.com/repos/${config.repository}`;
  const branch = `heads/agent/design-${encodeURIComponent(designId)}`;
  const sha = z.string().regex(/^[0-9a-f]{40}$/);
  const options = { headers: githubHeaders(config), redirect: "error" } as const;
  try {
    const reference = await request(`${repository}/git/ref/${branch}`, options);
    if (reference.ok) {
      return z.object({ ref: z.literal(`refs/${branch}`), object: z.object({ sha }) })
        .parse(await reference.json()).object.sha;
    }
    if (reference.status !== 404) throw new Error();

    const response = await request(
      `${repository}/commits/${encodeURIComponent(config.sourceRef)}`,
      options,
    );
    if (!response.ok) throw new Error();
    return z.object({ sha }).parse(await response.json()).sha;
  } catch {
    throw new HandoffError(
      502,
      "Could not resolve the source repository commit.",
      "SOURCE_UNAVAILABLE",
    );
  }
}

export async function requirePlanningPullRequest(
  config: PlanningConfig,
  input: { designId: string; prNumber: number; head: string },
  request: typeof fetch = fetch,
): Promise<void> {
  const response = await request(
    `https://api.github.com/repos/${config.repository}/pulls/${input.prNumber}`,
    { headers: githubHeaders(config), redirect: "error" },
  );
  const pr = response.ok ? await response.json() : null;
  if (pr?.state !== "open" || pr.head?.sha !== input.head ||
      pr.head?.ref !== `agent/design-${input.designId}` ||
      pr.head?.repo?.full_name !== config.repository) {
    throw new HandoffError(403, "The pull request must match the current design commit.");
  }
}

export async function dispatchPlanningWorkflow(
  config: PlanningConfig,
  jobId: string,
  designId: string,
  request: typeof fetch = fetch,
): Promise<{ runId: string }> {
  let response: Response;
  try {
    response = await request(
      `https://api.github.com/repos/${config.repository}/actions/workflows/${PLANNING_WORKFLOW}/dispatches`,
      {
        method: "POST",
        headers: githubHeaders(config),
        redirect: "error",
        body: JSON.stringify({
          ref: config.workflowRef,
          inputs: {
            job_id: jobId,
            design_id: designId,
            base_branch: config.sourceRef,
          },
        }),
      },
    );
  } catch {
    // The dispatch may have reached GitHub. Never automatically send it again.
    throw new HandoffError(
      503,
      "GitHub dispatch could not be confirmed. The existing job has been kept for reconciliation.",
      "DISPATCH_UNCONFIRMED",
    );
  }
  if (response.status >= 400 && response.status < 500) {
    throw new HandoffError(
      502,
      "GitHub rejected the technical planning workflow dispatch.",
      "DISPATCH_FAILED",
    );
  }
  try {
    if (response.status !== 200) throw new Error();
    const data = z
      .object({ workflow_run_id: z.number().int().positive().safe() })
      .parse(await response.json());
    return { runId: String(data.workflow_run_id) };
  } catch {
    throw new HandoffError(
      503,
      "GitHub dispatch could not be confirmed. The existing job has been kept for reconciliation.",
      "DISPATCH_UNCONFIRMED",
    );
  }
}
